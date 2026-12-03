/**
 * 对话压缩：把旧消息压成一段滚动摘要，控制上下文长度与 token 成本。
 *
 * 策略：预算超了就从最老的消息开始，每批 4 条交给模型合并进摘要；
 * 最近 `recentTurns` 条永远保留原文，不参与压缩（否则模型会"忘记刚才说过什么"）。
 */

import type { ChatModel } from '../llm/chat.ts'
import type { Session } from './types.ts'
import { approxTokens, truncate } from '../util/text.ts'

/** 摘要长度上限（字符）。太长的摘要等于没有压缩。 */
const MAX_SUMMARY_CHARS = 600

/** 每次压缩多少条消息。太小会导致调用次数多，太大摘要会丢细节。 */
const BATCH_SIZE = 4

const SUMMARY_SYSTEM_PROMPT = `你是对话摘要器。把「已有摘要」与「新增对话」合并成一段新摘要，供后续对话参考。

要求：
1. 保留事实、用户偏好与要求、已经得出的结论、未完成的事项；
2. 删除寒暄、重复内容与无关细节；
3. 不要加入对话里没有的信息，也不要推测；
4. 用中文，控制在 300 字以内，只输出摘要正文，不要任何前缀或解释。`

export interface CompressionResult {
  /** 压缩后的摘要（未压缩时等于原摘要） */
  summary: string
  /** 压缩后 summaryUpTo 的新值 */
  summaryUpTo: number
  /** 本次压缩掉了多少条消息 */
  compressedTurns: number
  /** 是否真的调用了模型 */
  called: boolean
}

/**
 * 判断是否需要压缩，并按需执行。
 *
 * @param options 会话、模型与预算
 * @returns 压缩结果（不修改传入的 session，由调用方决定是否写回）
 */
export async function compressSession(options: {
  session: Session
  chat: ChatModel
  budgetTokens: number
  recentTurns: number
  signal?: AbortSignal
}): Promise<CompressionResult> {
  const { session, chat, budgetTokens, recentTurns, signal } = options
  const pending = session.turns.slice(session.summaryUpTo)
  const pendingTokens = pending.reduce((sum, turn) => sum + turn.tokens, 0)

  let summary = session.summary
  const totalTokens = approxTokens(summary) + pendingTokens
  if (totalTokens <= budgetTokens || pending.length <= recentTurns) {
    return { summary, summaryUpTo: session.summaryUpTo, compressedTurns: 0, called: false }
  }

  let summaryUpTo = session.summaryUpTo
  let compressed = 0
  let remaining = [...pending]
  let remainingTokens = pendingTokens
  let called = false

  while (approxTokens(summary) + remainingTokens > budgetTokens && remaining.length > recentTurns) {
    const take = Math.min(BATCH_SIZE, remaining.length - recentTurns)
    if (take <= 0) break
    const batch = remaining.slice(0, take)

    summary = await summarize(summary, batch, chat, signal)
    called = true

    remaining = remaining.slice(take)
    remainingTokens -= batch.reduce((sum, turn) => sum + turn.tokens, 0)
    summaryUpTo += take
    compressed += take
  }

  return { summary, summaryUpTo, compressedTurns: compressed, called }
}

/** 调模型把一批消息合并进摘要；失败时保留原标题，避免"压缩把记忆压没了"。 */
async function summarize(
  previous: string,
  batch: Session['turns'],
  chat: ChatModel,
  signal?: AbortSignal,
): Promise<string> {
  const transcript = batch
    .map((turn) => `${turn.role === 'user' ? '用户' : '助理'}：${truncate(turn.content, 400)}`)
    .join('\n')

  const completion = await chat.complete(
    [
      { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `【已有摘要】\n${previous.length > 0 ? previous : '（无）'}\n\n【新增对话】\n${transcript}`,
      },
    ],
    { temperature: 0, maxTokens: 600, signal },
  )

  const text = completion.text.trim()
  if (text.length === 0) return previous
  return truncate(text, MAX_SUMMARY_CHARS)
}
