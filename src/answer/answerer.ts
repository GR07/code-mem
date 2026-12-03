/**
 * 问答服务：检索 → 组提示词 → 生成 → 引用校验。
 *
 * 它是唯一同时持有检索器与生成模型的地方，HTTP 层、CLI、测试都只调用这里，
 * 因此"带引用的回答"只有一份实现，不会出现命令行和网页结果不一致的问题。
 */

import type { AppConfig } from '../config.ts'
import type { ChatModel } from '../llm/chat.ts'
import type { Retriever, RetrieveOptions } from '../retrieve/types.ts'
import type { AnswerResult, Hit, RetrievedDoc } from '../types.ts'
import { buildReferences, parseCitations, toRetrievedDocs } from './citations.ts'
import { buildPrompt } from './prompt.ts'

export type AskEvent =
  | { type: 'retrieved'; retrieved: RetrievedDoc[] }
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'final'; result: AnswerResult }
  | { type: 'warning'; message: string }

export interface AnswerServiceDeps {
  retriever: Retriever
  chat: ChatModel
  config: AppConfig
}

/** 无命中时的兜底回答。 */
const NO_HIT_ANSWER = '没有在当前知识库中检索到与该问题相关的内容。可以换个说法提问，或确认相关文档已经入库。'

/**
 * 判断回答是不是"资料不足"式的拒答。
 *
 * 用于避免把"正确地拒答"误报成"答案缺少引用"——那会让用户以为系统出了毛病。
 */
export function looksLikeRefusal(answer: string): boolean {
  return /无法回答|资料(中|里)?(未|没有)(提及|说明|包含)|没有(相关|足够)的?(信息|内容|资料)/.test(answer)
}

export class AnswerService {
  private readonly retriever: Retriever
  private readonly chat: ChatModel
  private readonly config: AppConfig

  constructor(deps: AnswerServiceDeps) {
    this.retriever = deps.retriever
    this.chat = deps.chat
    this.config = deps.config
  }

  /** 当前使用的检索器名称。 */
  get retrieverName(): string {
    return this.retriever.name
  }

  /**
   * 非流式问答。
   *
   * @param question 用户问题
   * @param options 检索参数与中止信号
   * @returns 答案、参考文献与统计
   */
  async ask(question: string, options: RetrieveOptions = {}): Promise<AnswerResult> {
    const started = Date.now()
    const trimmed = question.trim()
    if (trimmed.length === 0) throw new Error('问题不能为空')

    const hits = await this.retriever.search(trimmed, options)
    if (hits.length === 0) {
      return this.emptyResult(trimmed, started, options.topK)
    }

    const prompt = buildPrompt(trimmed, hits)
    const completion = await this.chat.complete(prompt.messages, {
      thinking: this.config.thinking,
      signal: options.signal,
    })

    return this.finalize({
      question: trimmed,
      answer: completion.text,
      hits: prompt.includedHits,
      warnings: prompt.warnings,
      startedAt: started,
      usage: completion.usage,
      reasoning: completion.reasoning,
    })
  }

  /**
   * 流式问答：先推召回结果，再逐段推答案，最后推完整结果。
   *
   * @param question 用户问题
   * @param options 检索参数与中止信号
   */
  async *askStream(question: string, options: RetrieveOptions = {}): AsyncGenerator<AskEvent, void, void> {
    const started = Date.now()
    const trimmed = question.trim()
    if (trimmed.length === 0) throw new Error('问题不能为空')

    const hits = await this.retriever.search(trimmed, options)
    if (hits.length === 0) {
      yield { type: 'retrieved', retrieved: [] }
      yield { type: 'final', result: this.emptyResult(trimmed, started, options.topK) }
      return
    }

    const prompt = buildPrompt(trimmed, hits)
    yield { type: 'retrieved', retrieved: toRetrievedDocs(prompt.includedHits, new Set()) }

    let text = ''
    let reasoning = ''
    let usage: { promptTokens: number; completionTokens: number } = { promptTokens: 0, completionTokens: 0 }
    for await (const event of this.chat.stream(prompt.messages, {
      thinking: this.config.thinking,
      signal: options.signal,
    })) {
      if (event.type === 'delta') {
        text += event.text
        yield { type: 'delta', text: event.text }
      } else if (event.type === 'reasoning') {
        reasoning += event.text
        yield { type: 'thinking', text: event.text }
      } else if (event.type === 'usage') {
        usage = event.usage
      }
    }

    yield {
      type: 'final',
      result: this.finalize({
        question: trimmed,
        answer: text,
        hits: prompt.includedHits,
        warnings: prompt.warnings,
        startedAt: started,
        usage,
        reasoning,
      }),
    }
  }

  /** 把模型输出整理成结构化的答案结果。 */
  private finalize(input: {
    question: string
    answer: string
    hits: readonly Hit[]
    warnings: string[]
    startedAt: number
    usage: { promptTokens: number; completionTokens: number }
    reasoning?: string
  }): AnswerResult {
    const warnings = [...input.warnings]
    const rawAnswer = input.answer.trim()

    if (rawAnswer.length === 0) {
      warnings.push('模型返回了空内容')
    }

    const parsed = parseCitations(rawAnswer, input.hits.length)
    if (parsed.droppedIndices.length > 0) {
      warnings.push(
        `答案引用了不存在的编号 ${parsed.droppedIndices.map((index) => `[${index}]`).join('')}，已移除`,
      )
    }
    // 拒答本来就不该带引用，这时候再提示"缺少引用"只会制造噪音
    if (parsed.citedIndices.length === 0 && rawAnswer.length > 0 && !looksLikeRefusal(parsed.text)) {
      warnings.push('答案没有标注任何引用来源，结论可能缺少依据')
    }

    const citedSet = new Set(parsed.citedIndices)
    const references = buildReferences(parsed.citedIndices, input.hits)
    const retrieved = toRetrievedDocs(input.hits, citedSet)

    return {
      question: input.question,
      answer: parsed.text.length > 0 ? parsed.text : rawAnswer,
      references,
      retrieved,
      ...(input.reasoning !== undefined && input.reasoning.length > 0 ? { reasoning: input.reasoning } : {}),
      warnings,
      stats: {
        retriever: this.retriever.name,
        retrieved: input.hits.length,
        cited: references.length,
        latencyMs: Date.now() - input.startedAt,
        promptTokens: input.usage.promptTokens,
        completionTokens: input.usage.completionTokens,
      },
    }
  }

  /** 无命中时的结果对象。 */
  private emptyResult(question: string, startedAt: number, topK: number | undefined): AnswerResult {
    return {
      question,
      answer: NO_HIT_ANSWER,
      references: [],
      retrieved: [],
      warnings: [`没有召回任何片段（topK=${topK ?? this.config.topK}），可能问题与知识库无关或索引为空`],
      stats: {
        retriever: this.retriever.name,
        retrieved: 0,
        cited: 0,
        latencyMs: Date.now() - startedAt,
        promptTokens: 0,
        completionTokens: 0,
      },
    }
  }
}
