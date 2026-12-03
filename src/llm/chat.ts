/**
 * 生成模型：一次问答的"写答案"环节，以及 MCP 需要的工具调用（function calling）。
 *
 * 说明：工具调用只走非流式。百炼兼容模式里 `tools` 与 `stream` 同时使用并不可靠，
 * 所以带工具时先把"模型 → 工具 → 模型"的循环跑完，再把最终回答一次性交给前端；
 * 中间的每次工具调用都会作为事件推送给前端，用户不会觉得"卡住"。
 */

import type OpenAI from 'openai'
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions'
import type { AppConfig } from '../config.ts'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** 助手消息里的工具调用请求 */
  tool_calls?: ToolCall[]
  /** role=tool 时对应哪次调用 */
  tool_call_id?: string
  /** role=tool 时的工具名（部分实现需要） */
  name?: string
}

/** 一次工具调用请求。 */
export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** 传给模型的工具定义（JSON Schema）。 */
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ChatUsage {
  promptTokens: number
  completionTokens: number
  /** 其中用于"思考"的 token（模型支持时才有） */
  reasoningTokens?: number
}

export interface ChatOptions {
  temperature?: number
  maxTokens?: number
  /** 要求模型输出 JSON（提示词里必须出现 "JSON" 字样） */
  json?: boolean
  /** 可用工具；为空表示不启用工具调用 */
  tools?: ToolDefinition[]
  /** auto = 模型自行决定是否调用；none = 禁止 */
  toolChoice?: 'auto' | 'none'
  /** 开启思考模式（模型的 reasoning_content 会一起返回） */
  thinking?: boolean
  signal?: AbortSignal
}

export type ChatStreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  /** 流结束时若模型要求调用工具，一次性给出累积好的调用 */
  | { type: 'tool_calls'; calls: ToolCall[] }
  | { type: 'usage'; usage: ChatUsage }

export interface ChatCompletion {
  text: string
  /** 思考过程（模型支持思考模式时才有内容） */
  reasoning: string
  toolCalls: ToolCall[]
  usage: ChatUsage
  finishReason: string
}

/** 生成模型接口，便于替换成任意 OpenAI 兼容服务或离线 Mock。 */
export interface ChatModel {
  readonly model: string
  /**
   * 非流式生成（支持工具调用）。
   *
   * @param messages 对话消息
   * @param options 采样参数与工具定义
   * @returns 文本、工具调用、用量与结束原因
   */
  complete(messages: ChatMessage[], options?: ChatOptions): Promise<ChatCompletion>

  /**
   * 流式生成，逐段产出增量文本，最后产出一条用量事件。
   *
   * @param messages 对话消息
   * @param options 采样参数
   */
  stream(messages: ChatMessage[], options?: ChatOptions): AsyncGenerator<ChatStreamEvent, void, void>
}

/** 把内部消息转成 OpenAI SDK 的消息格式。 */
function toOpenAiMessages(messages: ChatMessage[]): ChatCompletionMessageParam[] {
  return messages.map((message): ChatCompletionMessageParam => {
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.tool_call_id ?? '', content: message.content }
    }
    if (message.role === 'assistant') {
      if (message.tool_calls && message.tool_calls.length > 0) {
        return {
          role: 'assistant',
          content: message.content.length > 0 ? message.content : null,
          tool_calls: message.tool_calls.map((call) => ({
            id: call.id,
            type: 'function' as const,
            function: { name: call.function.name, arguments: call.function.arguments },
          })),
        }
      }
      return { role: 'assistant', content: message.content }
    }
    if (message.role === 'system') return { role: 'system', content: message.content }
    return { role: 'user', content: message.content }
  })
}

/** OpenAI 兼容生成模型（百炼的 compatible-mode、DeepSeek 等）。 */
export class OpenAIChat implements ChatModel {
  readonly model: string
  private readonly client: OpenAI
  private readonly defaults: { temperature: number; maxTokens: number }
  /** 是否支持百炼的 enable_thinking 扩展字段（其它服务收到未知字段可能报 400） */
  private readonly thinkingField: boolean

  constructor(options: {
    client: OpenAI
    model: string
    temperature: number
    maxTokens: number
    thinkingField?: boolean
  }) {
    this.client = options.client
    this.model = options.model
    this.defaults = { temperature: options.temperature, maxTokens: options.maxTokens }
    this.thinkingField = options.thinkingField ?? true
  }

  async complete(messages: ChatMessage[], options: ChatOptions = {}): Promise<ChatCompletion> {
    const useTools = options.tools !== undefined && options.tools.length > 0 && options.toolChoice !== 'none'
    // enable_thinking 是百炼在 OpenAI 兼容模式上的扩展字段，SDK 类型里没有，这里用断言补上
    const params = {
      model: this.model,
      messages: toOpenAiMessages(messages),
      temperature: options.temperature ?? this.defaults.temperature,
      max_tokens: options.maxTokens ?? this.defaults.maxTokens,
      ...(options.json ? { response_format: { type: 'json_object' as const } } : {}),
      ...(useTools ? { tools: options.tools, tool_choice: (options.toolChoice ?? 'auto') as 'auto' } : {}),
      ...(this.thinkingField && options.thinking === true ? { enable_thinking: true } : {}),
    } as ChatCompletionCreateParamsNonStreaming

    const completion = await this.client.chat.completions.create(params, { signal: options.signal })

    const choice = completion.choices[0]
    const message = (choice?.message ?? {}) as {
      content?: string | null
      reasoning_content?: string
      tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
    }

    const toolCalls: ToolCall[] = (message.tool_calls ?? []).map((call) => ({
      id: call.id,
      type: 'function' as const,
      function: { name: call.function.name, arguments: call.function.arguments },
    }))

    const details = (completion.usage as { completion_tokens_details?: { reasoning_tokens?: number } } | undefined)
      ?.completion_tokens_details

    return {
      text: message.content ?? '',
      reasoning: message.reasoning_content ?? '',
      toolCalls,
      usage: {
        promptTokens: completion.usage?.prompt_tokens ?? 0,
        completionTokens: completion.usage?.completion_tokens ?? 0,
        ...(details?.reasoning_tokens !== undefined ? { reasoningTokens: details.reasoning_tokens } : {}),
      },
      finishReason: choice?.finish_reason ?? 'stop',
    }
  }

  async *stream(
    messages: ChatMessage[],
    options: ChatOptions = {},
  ): AsyncGenerator<ChatStreamEvent, void, void> {
    const useTools = options.tools !== undefined && options.tools.length > 0 && options.toolChoice !== 'none'
    const params = {
      model: this.model,
      messages: toOpenAiMessages(messages),
      temperature: options.temperature ?? this.defaults.temperature,
      max_tokens: options.maxTokens ?? this.defaults.maxTokens,
      stream: true,
      // 不加这个参数，流式响应不会带 usage，就没法统计 token 消耗
      stream_options: { include_usage: true },
      ...(useTools ? { tools: options.tools, tool_choice: (options.toolChoice ?? 'auto') as 'auto' } : {}),
      ...(this.thinkingField && options.thinking === true ? { enable_thinking: true } : {}),
    } as ChatCompletionCreateParamsStreaming

    const stream = await this.client.chat.completions.create(params, { signal: options.signal })

    let usage: ChatUsage = { promptTokens: 0, completionTokens: 0 }
    // 工具调用的参数是分片下发的，按 index 累积
    const calls: Array<{ id: string; name: string; args: string }> = []

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta as
        | {
            content?: string
            reasoning_content?: string
            tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>
          }
        | undefined

      if (delta?.reasoning_content) yield { type: 'reasoning', text: delta.reasoning_content }
      if (delta?.content) yield { type: 'delta', text: delta.content }

      for (const fragment of delta?.tool_calls ?? []) {
        const index = fragment.index ?? 0
        while (calls.length <= index) calls.push({ id: '', name: '', args: '' })
        const slot = calls[index]
        if (!slot) continue
        if (fragment.id) slot.id = fragment.id
        if (fragment.function?.name) slot.name = fragment.function.name
        if (fragment.function?.arguments) slot.args += fragment.function.arguments
      }

      if (chunk.usage) {
        const details = (chunk.usage as { completion_tokens_details?: { reasoning_tokens?: number } })
          .completion_tokens_details
        usage = {
          promptTokens: chunk.usage.prompt_tokens ?? 0,
          completionTokens: chunk.usage.completion_tokens ?? 0,
          ...(details?.reasoning_tokens !== undefined ? { reasoningTokens: details.reasoning_tokens } : {}),
        }
      }
    }

    const finished = calls.filter((call) => call.name.length > 0)
    if (finished.length > 0) {
      yield {
        type: 'tool_calls',
        calls: finished.map((call, index) => ({
          id: call.id.length > 0 ? call.id : `call-${index}`,
          type: 'function' as const,
          function: { name: call.name, arguments: call.args.length > 0 ? call.args : '{}' },
        })),
      }
    }
    yield { type: 'usage', usage }
  }
}

/**
 * 离线生成模型。
 *
 * 提供工具时，第一轮固定发起一次工具调用（第一个工具、空参数），
 * 拿到工具结果后再给出最终回答——这样"工具循环"在没有网络时也能被测试覆盖。
 */
export class MockChat implements ChatModel {
  readonly model = 'mock-chat'

  async complete(messages: ChatMessage[], options: ChatOptions = {}): Promise<ChatCompletion> {
    // 结构化输出场景（查询改写、技能路由、重排）：返回可被解析的 JSON
    if (options.json === true) {
      return {
        text: this.buildJson(messages),
        reasoning: options.thinking === true ? '模拟思考：按 JSON 格式输出。' : '',
        toolCalls: [],
        usage: { promptTokens: 0, completionTokens: 0 },
        finishReason: 'stop',
      }
    }

    const hasToolResult = messages.some((message) => message.role === 'tool')
    const firstTool = options.tools?.[0]

    if (firstTool && options.toolChoice !== 'none' && !hasToolResult) {
      return {
        text: '',
        reasoning: options.thinking === true ? '模拟思考：这个问题需要调用工具查一下。' : '',
        toolCalls: [
          {
            id: `call-${Date.now()}`,
            type: 'function',
            function: { name: firstTool.function.name, arguments: '{}' },
          },
        ],
        usage: { promptTokens: 0, completionTokens: 0 },
        finishReason: 'tool_calls',
      }
    }

    return {
      text: this.buildAnswer(messages),
      reasoning: options.thinking === true ? '模拟思考：先看资料，再组织回答。' : '',
      toolCalls: [],
      usage: { promptTokens: 0, completionTokens: 0 },
      finishReason: 'stop',
    }
  }

  async *stream(
    messages: ChatMessage[],
    options: ChatOptions = {},
  ): AsyncGenerator<ChatStreamEvent, void, void> {
    if (options.thinking === true) {
      for (const piece of ['模拟思考：先看资料，', '再组织回答。']) {
        yield { type: 'reasoning', text: piece }
      }
    }

    const hasToolResult = messages.some((message) => message.role === 'tool')
    const firstTool = options.tools?.[0]
    if (firstTool && options.toolChoice !== 'none' && !hasToolResult) {
      yield {
        type: 'tool_calls',
        calls: [
          { id: `call-${Date.now()}`, type: 'function', function: { name: firstTool.function.name, arguments: '{}' } },
        ],
      }
      yield { type: 'usage', usage: { promptTokens: 0, completionTokens: 0 } }
      return
    }

    const answer = this.buildAnswer(messages)
    for (const piece of answer.match(/[\s\S]{1,12}/g) ?? []) {
      yield { type: 'delta', text: piece }
    }
    yield { type: 'usage', usage: { promptTokens: 0, completionTokens: 0 } }
  }

  /** 离线模拟结构化输出：按系统提示词认出"路由 / 改写"两种场景。 */
  private buildJson(messages: ChatMessage[]): string {
    const system = messages.find((message) => message.role === 'system')?.content ?? ''
    const user = [...messages].reverse().find((message) => message.role === 'user')?.content ?? ''

    if (system.includes('技能路由器')) {
      const ids = [...system.matchAll(/^- ([a-z0-9-]+)：/gm)].map((match) => match[1])
      return JSON.stringify({ skill: ids[0] ?? '', reason: '离线模拟路由' })
    }
    if (system.includes('提取最主要的技术名词')) {
      const matched = /「([^」]{1,12})」/.exec(user)
      return JSON.stringify({ term: matched?.[1] ?? user.trim().split(/\s+/)[0]?.slice(0, 12) ?? '技术名词' })
    }
    if (system.includes('查询改写器')) {
      const matched = /当前问题：([\s\S]+)$/.exec(user)
      const question = (matched?.[1] ?? user).trim()
      return JSON.stringify({
        rewritten: question,
        expansions: [`${question} 详解`],
        intent: '概念解释',
      })
    }
    return '{}'
  }

  private buildAnswer(messages: ChatMessage[]): string {
    const toolMessages = messages.filter((message) => message.role === 'tool')
    const lastTool = toolMessages.at(-1)

    // 上下文可能放在 system 里（多轮 agent），也可能放在 user 里（单轮问答），两处都扫
    const text = messages.map((message) => message.content).join('\n')
    const entries: Array<{ id: number; memory: boolean }> = []
    for (const line of text.split('\n')) {
      const match = /^\[(\d+)\]\s/.exec(line)
      if (match?.[1]) entries.push({ id: Number(match[1]), memory: line.includes('历史对话') })
    }

    const toolPart = lastTool ? `工具返回「${lastTool.content.slice(0, 40)}」。` : ''

    if (entries.length === 0) {
      return toolPart.length > 0 ? `这是离线模拟回答：${toolPart}` : '根据现有资料无法回答这个问题。'
    }

    // 有历史对话记忆时优先引用它，方便测试"记忆被召回并被引用"这条链路
    const memoryEntries = entries.filter((entry) => entry.memory)
    const chosen = memoryEntries.length > 0 ? memoryEntries.slice(0, 1) : entries.slice(0, 2)
    const cited = chosen.map((entry) => `[${entry.id}]`).join('')
    return `这是离线模拟回答：${toolPart}根据检索到的资料，答案要点见${cited}。`
  }
}

/**
 * 按配置创建生成模型。
 *
 * @param config 应用配置
 * @param client 百炼客户端（mock 模式不需要）
 * @returns 生成模型实例
 */
export function createChat(config: AppConfig, client?: OpenAI): ChatModel {
  if (config.provider === 'mock') return new MockChat()
  if (!client) throw new Error('provider=dashscope 时必须传入 OpenAI 兼容客户端')
  return new OpenAIChat({
    client,
    model: config.chatModel,
    temperature: config.temperature,
    maxTokens: config.maxAnswerTokens,
    // enable_thinking 是百炼的扩展字段；换到 DeepSeek 等兼容端点时不带它
    thinkingField: /dashscope|aliyuncs/i.test(config.chatBaseUrl),
  })
}
