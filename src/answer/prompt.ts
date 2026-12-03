/**
 * 提示词构造：把召回片段编号后拼进上下文，并要求模型按编号标注来源。
 *
 * 两条硬约束：
 * 1. 编号必须由我们生成（[1]、[2]…），不能依赖模型自己数——模型数错时引用会指向
 *    错误文档，而"看起来又很合理"，这是 RAG 最难排查的问题之一；
 * 2. 上下文有长度预算，超了就截断/丢弃靠后的片段，并把这个事实作为 warning 上报，
 *    而不是让提示词悄悄超长报错。
 */

import type { ChatMessage } from '../llm/chat.ts'
import type { Hit } from '../types.ts'
import { truncate } from '../util/text.ts'

export const SYSTEM_PROMPT = `你是企业知识库问答助手。用户会提出专业问题，你只能依据下面提供的【参考资料】作答。

必须遵守：
1. 只使用参考资料中的事实。资料里没写的，不要用常识补全，也不要猜测。
2. 每条结论后面都要标注来源编号，格式为 [1]、[2]；一句话引用多条就写 [1][3]。
3. 编号必须是参考资料中真实存在的编号，不要编造。编号只用来支撑你给出的正面结论；如果资料里没有答案，就不要标注任何编号。
4. 如果参考资料不足以回答，直接说明「根据现有资料无法回答」，并指出还缺哪方面的信息；不要给出模糊推测。
5. 你只看到了检索到的少数几个片段，并不知道知识库全貌，所以不要对整体下结论：不要写「所有文档」「全部文档」「知识库中没有此类内容」，只写「提供的资料」。
6. 用中文回答，先给结论，再给关键依据；分点作答时每一点都要带来源。
7. 不要整段复述资料原文，用简洁的语言整合后回答。`

export interface PromptOptions {
  /** 单个片段最多保留的字符数 */
  maxCharsPerChunk?: number
  /** 全部参考资料的总字符预算 */
  maxTotalChars?: number
}

export interface PromptResult {
  messages: ChatMessage[]
  /** 真正进入提示词的片段，编号即它在数组中的位置 + 1 */
  includedHits: Hit[]
  warnings: string[]
}

/**
 * 构造对话消息。
 *
 * @param question 用户问题
 * @param hits 检索命中（已按相关性降序）
 * @param options 长度预算
 * @returns 消息、实际使用的片段与告警
 */
export function buildPrompt(question: string, hits: readonly Hit[], options: PromptOptions = {}): PromptResult {
  const maxCharsPerChunk = options.maxCharsPerChunk ?? 1500
  const maxTotalChars = options.maxTotalChars ?? 12000

  const blocks: string[] = []
  const includedHits: Hit[] = []
  const warnings: string[] = []
  let used = 0

  for (const hit of hits) {
    const text = truncate(hit.chunk.text, maxCharsPerChunk)
    const block = `[${includedHits.length + 1}] 文档：${hit.chunk.docTitle} ｜ 位置：${hit.chunk.locatorLabel}\n${text}`
    if (used + block.length > maxTotalChars && includedHits.length > 0) {
      warnings.push(`参考资料超出长度预算，已丢弃 ${hits.length - includedHits.length} 段。`)
      break
    }
    blocks.push(block)
    includedHits.push(hit)
    used += block.length
  }

  const userContent = `【参考资料】\n${blocks.join('\n\n')}\n\n【用户问题】\n${question}`

  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
    includedHits,
    warnings,
  }
}
