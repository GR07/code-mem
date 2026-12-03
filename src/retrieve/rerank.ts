/**
 * LLM 重排：让模型给候选段落打相关性分，再按分数取前 N。
 *
 * 为什么把它做成可选：
 * - 它多一次模型调用（延迟 + 成本），小知识库上 RRF 的排序通常已经够用；
 * - 但在"问题长、候选段互相相似、需要精确挑出唯一答案段"的场景，重排收益明显。
 *
 * 失败策略：重排只是优化，任何异常（超时、JSON 格式不对）都降级为原顺序，
 * 并把原因作为 warning 冒泡给用户，而不是让整次问答失败。
 */

import type { ChatModel } from '../llm/chat.ts'
import type { Hit } from '../types.ts'
import { parseLooseJson } from '../util/json.ts'
import { truncate } from '../util/text.ts'

interface RerankPayload {
  scores?: Array<{ id?: number; score?: number }>
}

export interface RerankOutcome {
  hits: Hit[]
  warning?: string
}

const SYSTEM_PROMPT = `你是检索结果重排器。给定用户问题与若干候选段落，判断每段与问题的相关性并打分。
只输出 JSON，不要输出解释、不要使用 Markdown 代码块。输出格式：
{"scores":[{"id":1,"score":0}]}
评分标准：10 = 段落直接给出问题答案；7-9 = 含关键信息但需整合；4-6 = 部分相关；1-3 = 仅主题相关；0 = 无关。`

/**
 * 用生成模型对候选段落重排。
 *
 * @param options 模型、问题、候选、保留条数与中止信号
 * @returns 重排后的命中（附 warning 表示发生了降级）
 */
export async function llmRerank(options: {
  chat: ChatModel
  question: string
  hits: readonly Hit[]
  topN: number
  signal?: AbortSignal
}): Promise<RerankOutcome> {
  const { chat, question, hits, topN, signal } = options
  if (hits.length <= 1) return { hits: hits.slice(0, topN) }

  const listing = hits
    .map((hit, index) => `[${index + 1}] ${truncate(hit.chunk.text.replace(/\s+/g, ' '), 400)}`)
    .join('\n')

  let raw: string
  try {
    const completion = await chat.complete(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `问题：${question}\n\n候选段落：\n${listing}` },
      ],
      { json: true, temperature: 0, maxTokens: 800, signal },
    )
    raw = completion.text
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { hits: hits.slice(0, topN), warning: `重排调用失败，已按原顺序返回：${message}` }
  }

  const payload = parseLooseJson<RerankPayload>(raw)
  if (!payload || !Array.isArray(payload.scores)) {
    return { hits: hits.slice(0, topN), warning: '重排返回的 JSON 无法解析，已按原顺序返回' }
  }

  const byIndex = new Map<number, number>()
  for (const item of payload.scores) {
    if (typeof item.id !== 'number' || typeof item.score !== 'number') continue
    byIndex.set(item.id, Math.max(0, Math.min(10, item.score)))
  }
  if (byIndex.size === 0) {
    return { hits: hits.slice(0, topN), warning: '重排没有返回有效分数，已按原顺序返回' }
  }

  const reranked: Hit[] = hits
    .map((hit, index): Hit | null => {
      const score = byIndex.get(index + 1)
      if (score === undefined) return null
      return { chunk: hit.chunk, score, scores: { ...hit.scores, rerank: score } }
    })
    .filter((hit): hit is Hit => hit !== null)
    .sort((a, b) => b.score - a.score)

  return { hits: reranked.slice(0, topN) }
}
