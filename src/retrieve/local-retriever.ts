/**
 * 本地检索器：向量召回 + BM25 召回 + RRF 融合 + 可选重排。
 *
 * 流程对应"专业问答"的真实需求：
 * - 用户问"部署需要改哪些环境变量"，语义相近但用词不同的段落靠向量召回；
 * - 用户问"QWEN_API_TIMEOUT 的默认值"，精确术语靠 BM25 召回；
 * - 两路融合后，再用 LLM 重排把"真正回答问题的段落"顶到最前面。
 */

import type { AppConfig } from '../config.ts'
import type { ChatModel } from '../llm/chat.ts'
import type { Embedder } from '../llm/embedder.ts'
import type { VectorIndex } from '../store/vector-index.ts'
import type { Hit } from '../types.ts'
import type { Bm25Index } from './bm25.ts'
import type { Retriever, RetrieveOptions } from './types.ts'
import { fuseRankedLists } from './fusion.ts'
import { llmRerank } from './rerank.ts'

export interface LocalRetrieverDeps {
  index: VectorIndex
  embedder: Embedder
  bm25: Bm25Index
  chat?: ChatModel
  config: AppConfig
}

/** 基于本地索引的检索器。 */
export class LocalRetriever implements Retriever {
  readonly name: string
  private readonly index: VectorIndex
  private readonly embedder: Embedder
  private readonly bm25: Bm25Index
  private readonly chat: ChatModel | undefined
  private readonly config: AppConfig

  constructor(deps: LocalRetrieverDeps) {
    this.index = deps.index
    this.embedder = deps.embedder
    this.bm25 = deps.bm25
    this.chat = deps.chat
    this.config = deps.config
    this.name = deps.config.retrievalMode === 'hybrid' ? 'local-hybrid' : 'local-dense'
  }

  async search(question: string, options: RetrieveOptions = {}): Promise<Hit[]> {
    const trimmed = question.trim()
    if (trimmed.length === 0) return []

    const topK = options.topK ?? this.config.topK
    const candidates = Math.max(this.config.candidates, topK)

    const embedded = await this.embedder.embed([trimmed], options.signal)
    const queryVector = embedded.vectors[0]
    if (!queryVector) throw new Error('查询向量化没有返回结果')

    const dense = this.index.search(queryVector, candidates)
    const denseScoreById = new Map(dense.map((item) => [item.chunk.chunkId, item.score]))

    const filtered =
      this.config.minScore > 0 ? dense.filter((item) => item.score >= this.config.minScore) : dense

    const mode = options.mode ?? this.config.retrievalMode
    if (mode === 'dense') {
      return filtered
        .slice(0, topK)
        .map((item) => ({ chunk: item.chunk, score: item.score, scores: { dense: item.score } }))
    }

    const bm25 = this.bm25.search(trimmed, candidates)
    const bm25ScoreById = new Map(bm25.map((item) => [item.chunk.chunkId, item.score]))

    const fused = fuseRankedLists(
      [filtered.map((item) => ({ chunk: item.chunk })), bm25.map((item) => ({ chunk: item.chunk }))],
      ['dense', 'bm25'],
      { k: this.config.rrfK, weights: [1, 0.8] },
    )

    let hits: Hit[] = fused.map((item) => ({
      chunk: item.chunk,
      score: item.score,
      scores: {
        dense: denseScoreById.get(item.chunk.chunkId),
        bm25: bm25ScoreById.get(item.chunk.chunkId),
      },
    }))

    const shouldRerank = options.rerank ?? this.config.rerank
    if (shouldRerank && this.chat && hits.length > topK) {
      const outcome = await llmRerank({
        chat: this.chat,
        question: trimmed,
        hits,
        topN: topK,
        signal: options.signal,
      })
      hits = outcome.hits
    }

    return hits.slice(0, topK)
  }
}
