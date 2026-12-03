/**
 * 本地向量库：一个目录三个文件。
 *
 *   .rag-index/
 *     manifest.json   索引清单（模型、维度、切块参数、每篇文档的哈希）
 *     chunks.jsonl    片段元数据，一行一个 JSON
 *     vectors.f32     与 chunks 顺序对齐的 float32 矩阵（行主序）
 *
 * 为什么不用 FAISS / Milvus：
 * - 作业规模在几千到几万块，暴力计算余弦只要几毫秒，ANN 索引属于过度设计；
 * - 三个纯文本/二进制文件可以被 git、可以肉眼检查、可以手写脚本迁移，
 *   对理解"向量库到底存了什么"更直观。
 * 规模真的上去（十万级以上）时，只需要替换 `search()` 的实现，其它层不用动。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { IndexManifest, IndexStats, StoredChunk } from '../types.ts'
import { ensureDir, readJson, writeFileAtomic, writeJson } from '../util/fs.ts'

export interface SaveInput {
  manifest: IndexManifest
  chunks: StoredChunk[]
  /** 长度必须等于 chunks.length * manifest.dim */
  vectors: Float32Array
}

export interface ScoredChunk {
  chunk: StoredChunk
  score: number
}

/** 内存中的向量索引；加载后常驻，查询走暴力点积。 */
export class VectorIndex {
  readonly manifest: IndexManifest
  readonly chunks: StoredChunk[]
  /** 行主序矩阵，每行一个已归一化的向量 */
  readonly vectors: Float32Array
  readonly dim: number

  private constructor(manifest: IndexManifest, chunks: StoredChunk[], vectors: Float32Array) {
    this.manifest = manifest
    this.chunks = chunks
    this.vectors = vectors
    this.dim = manifest.dim
  }

  /**
   * 从目录加载索引。
   *
   * @param dir 索引目录
   * @returns 索引实例；目录不存在时返回 null
   * @throws 三个文件互相不一致（多半是上次写入被中断）时抛出，提示重新入库
   */
  static async load(dir: string): Promise<VectorIndex | null> {
    const manifest = await readJson<IndexManifest>(path.join(dir, 'manifest.json'))
    if (!manifest) return null

    let chunksRaw: string
    let vectorsRaw: Buffer
    try {
      ;[chunksRaw, vectorsRaw] = await Promise.all([
        readFile(path.join(dir, 'chunks.jsonl'), 'utf8'),
        readFile(path.join(dir, 'vectors.f32')),
      ])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`索引文件不完整（${message}）。请重新执行 npm run ingest 重建索引。`)
    }

    const chunks = chunksRaw
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as StoredChunk)

    const vectors = new Float32Array(
      vectorsRaw.buffer.slice(vectorsRaw.byteOffset, vectorsRaw.byteOffset + vectorsRaw.byteLength),
    )

    const expected = chunks.length * manifest.dim
    if (vectors.length !== expected) {
      throw new Error(
        `索引损坏：${chunks.length} 个片段 × ${manifest.dim} 维应当有 ${expected} 个浮点数，实际 ${vectors.length} 个。` +
          '请重新执行 npm run ingest 重建索引。',
      )
    }

    return new VectorIndex(manifest, chunks, vectors)
  }

  /**
   * 写入索引目录。
   *
   * manifest.json 最后写：它相当于"提交标记"，中途失败时旧清单与新数据对不上，
   * 加载阶段会明确报错，而不是悄悄读到半份数据。
   *
   * @param dir 索引目录
   * @param input 清单、片段与向量
   */
  static async save(dir: string, input: SaveInput): Promise<void> {
    await ensureDir(dir)

    const lines = input.chunks.map((chunk) => JSON.stringify(chunk)).join('\n')
    await writeFileAtomic(path.join(dir, 'chunks.jsonl'), lines.length > 0 ? `${lines}\n` : '')

    const copy = new Float32Array(input.vectors)
    await writeFileAtomic(path.join(dir, 'vectors.f32'), Buffer.from(copy.buffer))

    await writeJson(path.join(dir, 'manifest.json'), input.manifest)
  }

  /**
   * 检索最相似的 k 个片段。
   *
   * @param query 查询向量（已归一化）
   * @param k 返回条数
   * @returns 按相似度降序排列的命中
   */
  search(query: Float32Array, k: number): ScoredChunk[] {
    if (query.length !== this.dim) {
      throw new Error(`查询向量是 ${query.length} 维，索引是 ${this.dim} 维，无法比较。`)
    }

    const count = this.chunks.length
    const limit = Math.max(1, Math.min(k, count))
    const rows: number[] = []
    const scores: number[] = []
    const vectors = this.vectors
    const dim = this.dim

    for (let row = 0; row < count; row++) {
      const offset = row * dim
      let dot = 0
      for (let d = 0; d < dim; d++) dot += (vectors[offset + d] ?? 0) * (query[d] ?? 0)

      if (rows.length === limit && dot <= (scores[limit - 1] ?? Number.NEGATIVE_INFINITY)) continue

      let position = scores.length
      while (position > 0 && (scores[position - 1] ?? 0) < dot) position--
      scores.splice(position, 0, dot)
      rows.splice(position, 0, row)
      if (scores.length > limit) {
        scores.pop()
        rows.pop()
      }
    }

    return rows.map((row, i) => ({
      chunk: this.chunks[row] as StoredChunk,
      score: scores[i] ?? 0,
    }))
  }

  /** 索引统计信息。 */
  stats(): IndexStats {
    return {
      exists: true,
      docs: this.manifest.docs.length,
      chunks: this.chunks.length,
      dim: this.dim,
      embeddingModel: this.manifest.embeddingModel,
      createdAt: this.manifest.createdAt,
      chunking: this.manifest.chunking,
    }
  }
}
