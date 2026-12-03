/**
 * 记忆索引：把对话片段向量化后存进本地索引，供后续"按需检索"。
 *
 * 复用 `VectorIndex` 的存储与检索实现（同一个磁盘格式），记忆条目本身存在
 * `entries.jsonl` 里，向量索引只负责相似度。这样"文档"和"记忆"两套数据
 * 走的是同一套经过测试的代码。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Embedder } from '../llm/embedder.ts'
import type { IndexManifest, Chunk, StoredChunk } from '../types.ts'
import { VectorIndex } from '../store/vector-index.ts'
import { ensureDir, exists, writeFileAtomic } from '../util/fs.ts'
import { sha1 } from '../util/hash.ts'
import { log } from '../util/log.ts'
import type { MemoryEntry, MemoryHit } from './types.ts'

const ENTRIES_FILE = 'entries.jsonl'

export interface MemorySearchOptions {
  /** 只在某个会话内检索（memoryScope=session 时使用） */
  sessionId?: string
  /** 排除这些消息所在的记忆（它们还在最近窗口里，不必重复注入） */
  excludeTurnIds?: ReadonlySet<string>
}

export class MemoryIndex {
  private readonly dir: string
  private readonly embedder: Embedder
  private entries: MemoryEntry[] = []
  private vectors = new Map<string, Float32Array>()
  private index: VectorIndex | null = null

  constructor(options: { dir: string; embedder: Embedder }) {
    this.dir = options.dir
    this.embedder = options.embedder
  }

  /** 已索引的记忆条数。 */
  get size(): number {
    return this.entries.length
  }

  /** 全部记忆（只读）。 */
  all(): readonly MemoryEntry[] {
    return this.entries
  }

  /**
   * 打开记忆索引；目录不存在时返回空索引。
   *
   * @param dir 索引目录
   * @param embedder 向量化器
   * @returns 记忆索引实例
   */
  static async open(dir: string, embedder: Embedder): Promise<MemoryIndex> {
    const store = new MemoryIndex({ dir, embedder })
    await store.load()
    return store
  }

  /**
   * 追加记忆并落盘。
   *
   * @param newEntries 新增记忆
   * @returns 实际新增条数（按 id 去重）
   */
  async add(newEntries: readonly MemoryEntry[]): Promise<number> {
    const known = new Set(this.entries.map((entry) => entry.id))
    const fresh = newEntries.filter((entry) => !known.has(entry.id))
    if (fresh.length === 0) return 0

    const { vectors } = await this.embedder.embed(fresh.map((entry) => entry.text))
    fresh.forEach((entry, position) => {
      const vector = vectors[position]
      if (!vector) throw new Error(`记忆 ${entry.id} 没有返回向量`)
      this.entries.push(entry)
      this.vectors.set(entry.id, vector)
    })

    await this.persist()
    return fresh.length
  }

  /**
   * 按需检索相关记忆。
   *
   * @param query 当前问题
   * @param topK 返回条数
   * @param options 会话过滤与排除条件
   * @returns 按相似度降序的命中
   */
  async search(query: string, topK: number, options: MemorySearchOptions = {}): Promise<MemoryHit[]> {
    if (topK <= 0 || this.entries.length === 0 || !this.index) return []

    const { vectors } = await this.embedder.embed([query])
    const queryVector = vectors[0]
    if (!queryVector) return []

    // 先多取一些，过滤之后再截断，避免过滤把结果打空
    const candidates = this.index.search(queryVector, Math.max(topK * 4, topK))
    const byId = new Map(this.entries.map((entry) => [entry.id, entry]))
    const hits: MemoryHit[] = []

    for (const candidate of candidates) {
      const entry = byId.get(candidate.chunk.chunkId)
      if (!entry) continue
      if (options.sessionId !== undefined && entry.sessionId !== options.sessionId) continue
      if (options.excludeTurnIds && entry.turnIds.some((id) => options.excludeTurnIds?.has(id))) continue
      hits.push({ entry, score: candidate.score })
      if (hits.length >= topK) break
    }

    return hits
  }

  /** 从磁盘恢复记忆与向量。 */
  private async load(): Promise<void> {
    if (!(await exists(this.dir))) return

    try {
      const raw = await readFile(path.join(this.dir, ENTRIES_FILE), 'utf8')
      this.entries = raw
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as MemoryEntry)
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined
      if (code !== 'ENOENT') {
        log.warn(`记忆条目读取失败，将从空开始：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }

    this.index = await VectorIndex.load(this.dir)
    if (!this.index) {
      // 有条目没索引（或上次写入被中断）：重建一次，避免记忆"存在但搜不到"
      log.warn(`记忆索引缺失，正在重建 ${this.entries.length} 条记忆的向量`)
      await this.rebuild()
      return
    }

    for (const chunk of this.index.chunks) {
      const start = chunk.vectorRow * this.index.dim
      this.vectors.set(chunk.chunkId, this.index.vectors.subarray(start, start + this.index.dim))
    }
  }

  /**
   * 按条件删除记忆条目（删会话、清孤儿时用）。
   *
   * 保留条目的向量原样复用，不需要重新调 embedding。
   *
   * @param predicate 返回 true 的条目会被删除
   * @returns 实际删除条数
   */
  async removeWhere(predicate: (entry: MemoryEntry) => boolean): Promise<number> {
    const kept = this.entries.filter((entry) => !predicate(entry))
    const removed = this.entries.length - kept.length
    if (removed === 0) return 0

    this.entries = kept
    const alive = new Set(kept.map((entry) => entry.id))
    for (const id of [...this.vectors.keys()]) {
      if (!alive.has(id)) this.vectors.delete(id)
    }

    await this.persist()
    return removed
  }

  /**
   * 删除某个会话的全部记忆（删除会话时同步调用）。
   *
   * @param sessionId 会话 id
   * @returns 实际删除条数
   */
  async removeBySession(sessionId: string): Promise<number> {
    return this.removeWhere((entry) => entry.sessionId === sessionId)
  }

  /**
   * 清理孤儿记忆：所属会话文件已经不存在的条目。
   *
   * @param existingSessionIds 现存的会话 id 集合
   * @returns 实际删除条数
   */
  async pruneOrphans(existingSessionIds: ReadonlySet<string>): Promise<number> {
    return this.removeWhere((entry) => !existingSessionIds.has(entry.sessionId))
  }

  /** 用现有条目重建向量索引。 */
  private async rebuild(): Promise<void> {
    if (this.entries.length === 0) return
    const { vectors } = await this.embedder.embed(this.entries.map((entry) => entry.text))
    this.entries.forEach((entry, position) => {
      const vector = vectors[position]
      if (vector) this.vectors.set(entry.id, vector)
    })
    await this.persist()
  }

  /** 把条目与向量一起写盘（先写条目，索引最后写，后者充当提交标记）。 */
  private async persist(): Promise<void> {
    await ensureDir(this.dir)

    const lines = this.entries.map((entry) => JSON.stringify(entry)).join('\n')
    await writeFileAtomic(path.join(this.dir, ENTRIES_FILE), lines.length > 0 ? `${lines}\n` : '')

    const dim = this.embedder.dim
    const vectors = new Float32Array(this.entries.length * dim)
    const chunks: StoredChunk[] = []

    this.entries.forEach((entry, row) => {
      const vector = this.vectors.get(entry.id) ?? new Float32Array(dim)
      vectors.set(vector, row * dim)
      chunks.push(toChunk(entry, row))
    })

    const manifest: IndexManifest = {
      formatVersion: 1,
      embeddingModel: this.embedder.model,
      dim,
      chunkerVersion: 1,
      chunking: { maxChars: 0, overlapChars: 0, minChars: 0 },
      createdAt: new Date().toISOString(),
      docs: [],
      totals: { docs: 0, chunks: chunks.length },
    }

    await VectorIndex.save(this.dir, { manifest, chunks, vectors })
    this.index = await VectorIndex.load(this.dir)
  }
}

/** 记忆条目 → 向量库里的 chunk（只为了复用检索代码）。 */
function toChunk(entry: MemoryEntry, row: number): StoredChunk {
  const chunk: Chunk = {
    chunkId: entry.id,
    docId: entry.sessionId,
    docTitle: entry.sessionTitle,
    sourcePath: `session:${entry.sessionId}`,
    index: row,
    text: entry.text,
    embedText: entry.text,
    contentHash: sha1(entry.text, 16),
    locator: {},
    locatorLabel: formatTime(entry.createdAt),
    charCount: entry.text.length,
  }
  return { ...chunk, vectorRow: row }
}

/** 把 ISO 时间渲染成"12-01 20:13"，记忆卡片上更好读。 */
export function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
