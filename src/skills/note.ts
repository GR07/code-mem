/**
 * 笔记的标题提取。
 *
 * 技能要求"标题 = 问题里的主要技术名词"，这活交给模型最省事；
 * 模型失败时退化成"截断问题"，保证总能存下来。
 */

import type { ChatModel } from '../llm/chat.ts'
import { parseLooseJson } from '../util/json.ts'
import { log } from '../util/log.ts'
import { truncate } from '../util/text.ts'

const SYSTEM_PROMPT = `从用户问题里提取最主要的技术名词，用作笔记标题。

规则：
- 只输出名词本身，2–12 个字；不要整句，不要"是什么""怎么用"这类疑问词。
- 优先专有名词与缩写（ReAct、MCP、RAG、多智能体编排、工具调用）。
- 只输出 JSON：{"term":"技术名词"}`

/** 去掉疑问词与标点，作为模型失败时的兜底标题。 */
function fallbackTerm(question: string): string {
  const cleaned = question
    .replace(/[？?。！!，,、：:；;"'“”‘’（）()]/g, ' ')
    .replace(/是什么|为什么|怎么样|怎么|如何|哪些|有没有|吗|呢|的|了|和|与|及/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const candidate = cleaned.split(' ').sort((a, b) => b.length - a.length)[0] ?? question
  return truncate(candidate, 12) || '未命名笔记'
}

/**
 * 提取笔记标题。
 *
 * @param options 模型与问题
 * @returns 2–12 字的技术名词；模型不可用时返回启发式结果
 */
export async function extractNoteTerm(options: {
  chat: ChatModel
  question: string
  signal?: AbortSignal
}): Promise<string> {
  try {
    const completion = await options.chat.complete(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: options.question },
      ],
      { json: true, temperature: 0, maxTokens: 80, signal: options.signal },
    )
    const parsed = parseLooseJson<{ term?: unknown }>(completion.text)
    if (parsed && typeof parsed.term === 'string') {
      const term = parsed.term.trim().replace(/^["'「」]+|["'「」]+$/g, '')
      if (term.length > 0 && term.length <= 20) return term
    }
  } catch (error) {
    log.warn(`笔记标题提取失败，使用启发式标题：${error instanceof Error ? error.message : String(error)}`)
  }
  return fallbackTerm(options.question)
}
