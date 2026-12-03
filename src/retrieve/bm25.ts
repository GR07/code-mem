/**
 * BM25 关键词检索。
 *
 * 稠密向量擅长"意思相近"，但会漏掉精确术语：型号、错误码、函数名、人名。
 * 专业问答里这类词恰恰是刚需，所以补一路 BM25，最后再用 RRF 与向量结果融合。
 *
 * 实现是标准 BM25（k1=1.2, b=0.75），倒排表在内存里构建，规模几千块时毫秒级。
 */

import type { Chunk } from '../types.ts'
import { tokenize } from '../util/tokenize.ts'

export interface Bm25Hit {
  chunk: Chunk
  score: number
}

interface Posting {
  row: number
  tf: number
}

/** 内存倒排索引。 */
export class Bm25Index {
  private readonly chunks: readonly Chunk[]
  private readonly postings: Map<string, Posting[]>
  private readonly lengths: number[]
  private readonly averageLength: number
  private readonly k1: number
  private readonly b: number

  constructor(chunks: readonly Chunk[], options: { k1?: number; b?: number } = {}) {
    this.chunks = chunks
    this.k1 = options.k1 ?? 1.2
    this.b = options.b ?? 0.75
    this.postings = new Map()
    this.lengths = []

    let total = 0
    for (let row = 0; row < chunks.length; row++) {
      const chunk = chunks[row]
      if (!chunk) continue
      // 把文档标题一起参与索引：用户经常直接问"某某文档里的……"
      const tokens = tokenize(`${chunk.docTitle} ${chunk.text}`)
      this.lengths[row] = tokens.length
      total += tokens.length

      const local = new Map<string, number>()
      for (const token of tokens) local.set(token, (local.get(token) ?? 0) + 1)
      for (const [term, tf] of local) {
        const list = this.postings.get(term)
        if (list) list.push({ row, tf })
        else this.postings.set(term, [{ row, tf }])
      }
    }

    this.averageLength = chunks.length > 0 ? total / chunks.length : 0
  }

  /** 索引里的片段数。 */
  get size(): number {
    return this.chunks.length
  }

  /**
   * 检索。
   *
   * @param query 查询文本
   * @param k 返回条数
   * @returns 按 BM25 分数降序的命中
   */
  search(query: string, k: number): Bm25Hit[] {
    const tokens = tokenize(query)
    if (tokens.length === 0 || this.chunks.length === 0) return []

    const queryTf = new Map<string, number>()
    for (const token of tokens) queryTf.set(token, (queryTf.get(token) ?? 0) + 1)

    const scores = new Map<number, number>()
    const total = this.chunks.length

    for (const [term, qtf] of queryTf) {
      const postings = this.postings.get(term)
      if (!postings || postings.length === 0) continue

      const df = postings.length
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5))

      for (const posting of postings) {
        const length = this.lengths[posting.row] ?? 0
        const denominator =
          posting.tf + this.k1 * (1 - this.b + (this.b * length) / (this.averageLength || 1))
        const score = (idf * posting.tf * (this.k1 + 1)) / (denominator || 1)
        scores.set(posting.row, (scores.get(posting.row) ?? 0) + score * qtf)
      }
    }

    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(1, k))
      .map(([row, score]) => ({ chunk: this.chunks[row] as Chunk, score }))
  }
}
