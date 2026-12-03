/**
 * 文本向量化。
 *
 * 关键约束（来自百炼官方文档）：
 * - `text-embedding-v3/v4` 单次请求最多 10 条文本、单条最多 8192 token；
 * - 返回的 `data` 数组顺序**不保证**与输入一致，必须按 `data[i].index` 归位，
 *   否则会把 A 文档的向量写到 B 文档上，且检索结果看起来"只是不太准"，很难发现；
 * - 维度在建库时固定，查询时必须用同一个维度，否则余弦相似度算出来没有意义。
 *
 * 因此这里统一做三件事：分批、按 index 归位、归一化（存单位向量，检索时点积即余弦）。
 */

import type OpenAI from 'openai'
import type { AppConfig } from '../config.ts'
import { isRetryable, mapLimit, withRetry } from '../util/async.ts'
import { log } from '../util/log.ts'
import { approxTokens, truncate } from '../util/text.ts'
import { tokenize } from '../util/tokenize.ts'

/** 单次向量化的返回：向量、消耗的 token、实际请求数。 */
export interface EmbeddingResult {
  vectors: Float32Array[]
  tokens: number
  requests: number
}

/** 向量化器：把文本批量转成向量。 */
export interface Embedder {
  /** 模型 id，会写进索引清单，用于校验"索引与当前模型是否一致" */
  readonly model: string
  /** 向量维度 */
  readonly dim: number
  /**
   * 批量向量化，返回顺序与输入严格一致。
   *
   * @param texts 待向量化文本
   * @param signal 中止信号
   * @returns 向量与用量统计
   */
  embed(texts: readonly string[], signal?: AbortSignal): Promise<EmbeddingResult>
}

/** 单条文本的 token 上限（v3/v4 为 8192），超过要先截断，否则整批失败。 */
const MAX_TOKENS_PER_TEXT = 8000

/** 把数组归一化为单位向量；零向量原样返回。 */
export function normalize(vector: Float32Array): Float32Array {
  let sum = 0
  for (let i = 0; i < vector.length; i++) {
    const value = vector[i] ?? 0
    sum += value * value
  }
  if (sum === 0) return vector
  const length = Math.sqrt(sum)
  for (let i = 0; i < vector.length; i++) {
    vector[i] = (vector[i] ?? 0) / length
  }
  return vector
}

/** 百炼（OpenAI 兼容模式）向量化器。 */
export class DashScopeEmbedder implements Embedder {
  readonly model: string
  readonly dim: number
  private readonly client: OpenAI
  private readonly batch: number
  private readonly concurrency: number

  constructor(options: {
    client: OpenAI
    model: string
    dim: number
    batch: number
    concurrency: number
  }) {
    this.client = options.client
    this.model = options.model
    this.dim = options.dim
    this.batch = Math.max(1, options.batch)
    this.concurrency = Math.max(1, options.concurrency)
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<EmbeddingResult> {
    if (texts.length === 0) return { vectors: [], tokens: 0, requests: 0 }

    const prepared = texts.map((text) => this.prepare(text))
    const batches: Array<{ start: number; items: string[] }> = []
    for (let i = 0; i < prepared.length; i += this.batch) {
      batches.push({ start: i, items: prepared.slice(i, i + this.batch) })
    }

    const vectors: Float32Array[] = new Array(prepared.length)
    let tokens = 0
    let requests = 0

    await mapLimit(batches, this.concurrency, async (batch) => {
      const response = await withRetry(
        () =>
          this.client.embeddings.create(
            {
              model: this.model,
              input: batch.items,
              dimensions: this.dim,
              encoding_format: 'float',
            },
            { signal },
          ),
        {
          attempts: 4,
          shouldRetry: isRetryable,
          onRetry: (error, attempt, delayMs) => {
            const status = typeof error === 'object' && error !== null && 'status' in error
              ? (error as { status?: unknown }).status
              : undefined
            log.warn(`向量化失败（HTTP ${String(status ?? '?')}），${Math.round(delayMs)}ms 后第 ${attempt} 次重试`)
          },
        },
      )

      requests++
      tokens += response.usage?.total_tokens ?? 0

      if (response.data.length !== batch.items.length) {
        throw new Error(
          `向量化返回条数不匹配：请求 ${batch.items.length} 条，返回 ${response.data.length} 条。`,
        )
      }

      for (const item of response.data) {
        const localIndex = item.index ?? 0
        if (localIndex < 0 || localIndex >= batch.items.length) {
          throw new Error(`向量化返回了非法 index=${localIndex}，无法与输入对齐。`)
        }
        const vector = Float32Array.from(item.embedding)
        if (vector.length !== this.dim) {
          throw new Error(
            `向量维度不匹配：配置 ${this.dim} 维，服务返回 ${vector.length} 维。` +
              `请确认 RAG_EMBED_DIM 与索引建库时使用的维度一致。`,
          )
        }
        vectors[batch.start + localIndex] = normalize(vector)
      }
    })

    for (let i = 0; i < vectors.length; i++) {
      if (!vectors[i]) throw new Error(`第 ${i} 条文本没有得到向量，请重试入库。`)
    }
    return { vectors, tokens, requests }
  }

  /** 单条文本超长时截断，避免整批因一条超限全部失败。 */
  private prepare(text: string): string {
    const tokens = approxTokens(text)
    if (tokens <= MAX_TOKENS_PER_TEXT) return text
    log.warn(`单条文本约 ${tokens} token，超过 ${MAX_TOKENS_PER_TEXT}，已截断后再向量化`)
    return truncate(text, MAX_TOKENS_PER_TEXT)
  }
}

/** 32 位 FNV-1a 哈希，用于把 token 稳定映射到向量维度上。 */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * 离线向量化器：用哈希把 token 打到固定维度上。
 *
 * 它不是真正的语义模型，但同样的词会落到同样的维度，所以"文本相似 → 向量相似"
 * 这个性质成立，足以在无网络、无 API Key 的情况下测试整条流水线。
 */
export class MockEmbedder implements Embedder {
  readonly model = 'mock-embedding'
  readonly dim: number

  constructor(dim = 256) {
    this.dim = dim
  }

  async embed(texts: readonly string[]): Promise<EmbeddingResult> {
    return {
      vectors: texts.map((text) => this.vectorize(text)),
      tokens: 0,
      requests: 0,
    }
  }

  private vectorize(text: string): Float32Array {
    const vector = new Float32Array(this.dim)
    for (const token of tokenize(text)) {
      const hash = fnv1a(token)
      const index = hash % this.dim
      const sign = (hash & 0x80000000) === 0 ? 1 : -1
      vector[index] = (vector[index] ?? 0) + sign
    }
    return normalize(vector)
  }
}

/**
 * 按配置创建向量化器。
 *
 * @param config 应用配置
 * @param client 百炼客户端（mock 模式下不需要）
 * @returns 向量化器实例
 */
export function createEmbedder(config: AppConfig, client?: OpenAI): Embedder {
  if (config.provider === 'mock') return new MockEmbedder(256)
  if (!client) throw new Error('provider=dashscope 时必须传入 OpenAI 兼容客户端')
  return new DashScopeEmbedder({
    client,
    model: config.embedModel,
    dim: config.embedDim,
    batch: config.embedBatch,
    concurrency: config.embedConcurrency,
  })
}
