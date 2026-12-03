/**
 * 工具调用循环：模型 → 工具 → 模型，直到模型给出最终回答。
 *
 * 三道护栏：
 * - 轮数上限（默认 3 轮），防止模型无限调工具；
 * - 单次工具结果截断（默认 4000 字），防止一次返回把上下文撑爆；
 * - 达到上限后用 `tool_choice: none` 再问一次，强制模型基于已有结果作答。
 */

import type { ChatMessage, ChatModel, ChatUsage } from '../llm/chat.ts'
import type { Toolbox } from '../tools/toolbox.ts'
import { log } from '../util/log.ts'
import { truncate } from '../util/text.ts'

/** 一次工具调用的摘要（给前端和日志看）。 */
export interface ToolCallSummary {
  round: number
  name: string
  args: Record<string, unknown>
  ok: boolean
  preview: string
  durationMs: number
}

export interface ToolLoopResult {
  text: string
  /** 各轮思考过程拼接（开启思考模式时才有） */
  reasoning: string
  usage: ChatUsage
  toolCalls: ToolCallSummary[]
  rounds: number
  warnings: string[]
}

export type ToolLoopEvent =
  | { type: 'tool'; call: ToolCallSummary }
  | { type: 'reasoning'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; result: ToolLoopResult }

/** 解析模型给的工具参数（可能是坏 JSON）。 */
function parseArguments(raw: string): Record<string, unknown> {
  const text = raw.trim()
  if (text.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    log.warn(`工具参数不是合法 JSON：${truncate(text, 120)}`)
    return {}
  }
}

/**
 * 跑一次带工具的对话循环。
 *
 * @param options 模型、初始消息、工具注册表与护栏参数
 * @yields 每次工具调用，以及最后的完整结果
 */
export async function* runToolLoop(options: {
  chat: ChatModel
  messages: ChatMessage[]
  toolbox: Toolbox
  maxRounds?: number
  maxToolChars?: number
  /** 是否开启思考模式 */
  thinking?: boolean
  /** 用流式请求（思考过程与答案边生成边推送） */
  streaming?: boolean
  /** 写操作前向用户确认；不提供则视为拒绝 */
  confirmTool?: (request: { name: string; args: Record<string, unknown> }) => Promise<boolean>
  signal?: AbortSignal
}): AsyncGenerator<ToolLoopEvent, void, void> {
  const { chat, toolbox } = options
  const maxRounds = options.maxRounds ?? 3
  const maxToolChars = options.maxToolChars ?? 4000
  const messages = [...options.messages]
  const usage: ChatUsage = { promptTokens: 0, completionTokens: 0 }
  const calls: ToolCallSummary[] = []
  const warnings: string[] = []
  let reasoning = ''

  const tools = toolbox.tools

  for (let round = 1; round <= maxRounds; round++) {
    let text = ''
    let toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = []

    if (options.streaming === true) {
      for await (const event of chat.stream(messages, {
        tools,
        toolChoice: 'auto',
        thinking: options.thinking,
        signal: options.signal,
      })) {
        if (event.type === 'delta') {
          text += event.text
          yield { type: 'delta', text: event.text }
        } else if (event.type === 'reasoning') {
          reasoning += event.text
          yield { type: 'reasoning', text: event.text }
        } else if (event.type === 'tool_calls') {
          toolCalls = event.calls
        } else {
          usage.promptTokens += event.usage.promptTokens
          usage.completionTokens += event.usage.completionTokens
          if (event.usage.reasoningTokens !== undefined) {
            usage.reasoningTokens = (usage.reasoningTokens ?? 0) + event.usage.reasoningTokens
          }
        }
      }
    } else {
      const completion = await chat.complete(messages, {
        tools,
        toolChoice: 'auto',
        thinking: options.thinking,
        signal: options.signal,
      })
      text = completion.text
      toolCalls = completion.toolCalls
      if (completion.reasoning.length > 0) {
        reasoning += `${reasoning.length > 0 ? '\n\n' : ''}${completion.reasoning}`
        yield { type: 'reasoning', text: completion.reasoning }
      }
      usage.promptTokens += completion.usage.promptTokens
      usage.completionTokens += completion.usage.completionTokens
      if (completion.usage.reasoningTokens !== undefined) {
        usage.reasoningTokens = (usage.reasoningTokens ?? 0) + completion.usage.reasoningTokens
      }
    }

    if (toolCalls.length === 0) {
      yield {
        type: 'done',
        result: { text, reasoning, usage, toolCalls: calls, rounds: round, warnings },
      }
      return
    }

    messages.push({ role: 'assistant', content: text, tool_calls: toolCalls })

    for (const call of toolCalls) {
      const args = parseArguments(call.function.arguments)
      const started = Date.now()

      // 写操作先问用户：拒绝时不执行，把"被拒绝"作为工具结果回传给模型
      if (toolbox.needsConfirmation(call.function.name)) {
        const approved = options.confirmTool !== undefined
          ? await options.confirmTool({ name: call.function.name, args })
          : false
        if (!approved) {
          const denied: ToolCallSummary = {
            round,
            name: call.function.name,
            args,
            ok: false,
            preview: '用户拒绝执行（未做任何修改）',
            durationMs: Date.now() - started,
          }
          calls.push(denied)
          yield { type: 'tool', call: denied }
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: '用户拒绝执行该写操作，没有做任何修改。请告知用户，并询问是否需要调整内容后重试。',
          })
          continue
        }
      }

      const outcome = await toolbox.call(call.function.name, args, { signal: options.signal })
      const summary: ToolCallSummary = {
        round,
        name: call.function.name,
        args,
        ok: outcome.ok,
        preview: truncate(outcome.text.replace(/\s+/g, ' '), 200),
        durationMs: Date.now() - started,
      }
      calls.push(summary)
      yield { type: 'tool', call: summary }

      // 参数校验失败是可自愈的（模型会重试），不当作告警噪音
      if (!outcome.ok && outcome.invalid !== true) {
        warnings.push(`工具 ${call.function.name} 返回错误：${truncate(outcome.text, 120)}`)
      }

      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: truncate(outcome.text, maxToolChars),
      })
    }
  }

  warnings.push(`工具调用达到轮数上限（${maxRounds} 轮），已停止继续调用`)
  const completion = await chat.complete(messages, {
    tools,
    toolChoice: 'none',
    thinking: options.thinking,
    signal: options.signal,
  })
  usage.promptTokens += completion.usage.promptTokens
  usage.completionTokens += completion.usage.completionTokens
  if (completion.reasoning.length > 0) {
    reasoning += `${reasoning.length > 0 ? '\n\n' : ''}${completion.reasoning}`
  }

  yield {
    type: 'done',
    result: { text: completion.text, reasoning, usage, toolCalls: calls, rounds: maxRounds, warnings },
  }
}
