/**
 * 查询重写与扩展（Query Rewriting / Expansion）。
 *
 * 解决两个实际问题：
 * 1. 指代消解：多轮里"它的默认值呢"，直接拿去检索召不回东西；
 * 2. 措辞差异：文档写"连接池大小"，用户问"数据库连接数配多少"。
 *
 * 一次模型调用拿到"自包含问句 + 若干改写版本"，检索时多路召回再融合（RRF）。
 * 生成假设性答案再检索（HyDE）也在这里，作为可选的第三条路。
 */

import type { ChatMessage, ChatModel } from '../llm/chat.ts'
import type { ChatTurn } from '../memory/types.ts'
import { parseLooseJson } from '../util/json.ts'
import { log } from '../util/log.ts'
import { truncate } from '../util/text.ts'

export interface RewriteResult {
  /** 补齐指代后的自包含问句（失败时等于原问题） */
  rewritten: string
  /** 其它说法，用于多路召回 */
  expansions: string[]
  /** HyDE：假设性答案（可选） */
  hypothetical?: string
  /** 意图标签（查价格 / 比参数 / 找案例 …） */
  intent?: string
  /** 是否真的调用了模型 */
  used: boolean
  error?: string
}

const SYSTEM_PROMPT = `你是检索查询改写器。给定用户问题和最近几轮对话，输出用于检索的改写结果。

规则：
1. rewritten：把指代、省略补全成独立可检索的问句（"它""这个"要还原成具体名词）；原问题已经清晰就原样返回。
2. expansions：2 条语义相同但措辞不同的检索式，用来扩大召回；专有名词（型号、参数名、错误码）必须保留。
3. intent：用 2–6 个字概括意图，例如「查参数」「比价格」「找案例」「概念解释」。
4. 不要编造事实，不要回答问题，只做改写。

只输出 JSON：{"rewritten":"...","expansions":["...","..."],"intent":"..."}`

/**
 * 改写查询。
 *
 * @param options 模型、问题、最近对话
 * @returns 改写结果；模型失败时回退为原问题（used=false）
 */
export async function rewriteQuery(options: {
  chat: ChatModel
  question: string
  recent?: readonly ChatTurn[]
  signal?: AbortSignal
}): Promise<RewriteResult> {
  const history: ChatMessage[] = (options.recent ?? [])
    .slice(-4)
    .map((turn) => ({ role: turn.role, content: truncate(turn.content, 300) }))

  // 把最近对话拼进 user 消息，避免历史里的旧问题干扰模型
  const contextLines = history
    .map((message) => `${message.role === 'user' ? '用户' : '助理'}：${message.content}`)
    .join('\n')

  const userContent =
    contextLines.length > 0
      ? `最近对话：\n${contextLines}\n\n当前问题：${options.question}`
      : `当前问题：${options.question}`

  try {
    const completion = await options.chat.complete(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
      { json: true, temperature: 0, maxTokens: 400, signal: options.signal },
    )

    const parsed = parseLooseJson<{ rewritten?: unknown; expansions?: unknown; intent?: unknown }>(completion.text)
    if (!parsed) {
      return { rewritten: options.question, expansions: [], used: false, error: '改写结果不是合法 JSON' }
    }

    const rewritten =
      typeof parsed.rewritten === 'string' && parsed.rewritten.trim().length > 0
        ? parsed.rewritten.trim()
        : options.question

    const expansions = Array.isArray(parsed.expansions)
      ? parsed.expansions
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0 && item !== rewritten)
          .slice(0, 3)
      : []

    return {
      rewritten,
      expansions,
      intent: typeof parsed.intent === 'string' ? parsed.intent.trim() : undefined,
      used: true,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.warn(`查询改写失败，使用原问题检索：${message}`)
    return { rewritten: options.question, expansions: [], used: false, error: message }
  }
}
