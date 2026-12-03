/**
 * 个人助理：把「知识库问答」和「对话记忆」合成一个多轮 agent。
 *
 * 一次提问的完整流程：
 *   加载会话 → 追加用户消息 → 超预算则压缩旧消息成摘要 → 语义召回相关历史记忆
 *   → 召回知识库片段 → 统一编号拼上下文 → 生成 → 校验引用 → 写回会话 + 入记忆库
 *
 * 两条信息路径互不干扰：知识库负责"事实"，记忆负责"我们之前说过什么"。
 */

import { randomUUID } from 'node:crypto'
import type { AppConfig } from '../config.ts'
import type { ChatModel, ChatUsage } from '../llm/chat.ts'
import type { Embedder } from '../llm/embedder.ts'
import type { Retriever } from '../retrieve/types.ts'
import type { AnswerResult, Hit, RetrievedDoc } from '../types.ts'
import { buildReferences, parseCitations, toRetrievedDocs } from '../answer/citations.ts'
import { looksLikeRefusal } from '../answer/answerer.ts'
import { compressSession } from '../memory/compressor.ts'
import type { MemoryIndex } from '../memory/memory-index.ts'
import type { SessionStore } from '../memory/session-store.ts'
import type { ChatTurn, MemoryHit, MemoryTrace, Session } from '../memory/types.ts'
import type { McpRegistry } from '../mcp/registry.ts'
import type { Toolbox } from '../tools/toolbox.ts'
import type { SkillDefinition, SkillRoute } from '../skills/types.ts'
import type { SkillRouter } from '../skills/router.ts'
import { rewriteQuery } from '../skills/rewrite.ts'
import type { RewriteResult } from '../skills/rewrite.ts'
import { extractNoteTerm } from '../skills/note.ts'
import { fuseRankedLists } from '../retrieve/fusion.ts'
import { log } from '../util/log.ts'
import { approxTokens, truncate } from '../util/text.ts'
import { buildAgentMessages } from './agent-context.ts'
import type { AgentContextResult } from './agent-context.ts'
import { runToolLoop } from './tool-loop.ts'
import type { ToolCallSummary, ToolLoopResult } from './tool-loop.ts'

/** 带会话信息的回答结果。 */
export interface AgentAnswer extends AnswerResult {
  sessionId: string
  sessionTitle: string
  /** 本轮是否新建了会话 */
  createdSession: boolean
  /** 本轮调用过的外部工具 */
  toolCalls?: ToolCallSummary[]
  /** 模型的思考过程（开启思考模式时才有） */
  thinking?: string
  /** 本次命中的技能与查询改写结果 */
  skill?: {
    id: string
    name: string
    reason: string
    matched: string[]
    /** 改写后的检索问句（没开改写时为空） */
    rewritten?: string
    expansions?: string[]
    intent?: string
    kb: boolean
    /** 这次检索是否做了重排（由技能或配置决定） */
    rerank?: boolean
  }
  /** 知识库没检索到，已要求模型详细回答并保存笔记 */
  noteRequested?: boolean
  /** 宿主代存的笔记（技能 note-on-empty 生效时） */
  note?: { term: string; ok: boolean; error?: string }
}

export type AgentEvent =
  | { type: 'session'; sessionId: string; title: string; created: boolean }
  | { type: 'memory'; trace: MemoryTrace }
  | { type: 'skill'; skill: NonNullable<AgentAnswer['skill']> }
  | { type: 'retrieved'; retrieved: RetrievedDoc[] }
  | { type: 'tool'; call: ToolCallSummary }
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'final'; result: AgentAnswer }
  | { type: 'error'; message: string }

/**
 * 知识库召回的相似度低于这个值时，认为"这问题跟知识库无关"，
 * 此时答案没有引用是正常的（闲聊、工具问答），不该提示"缺少依据"。
 */
const RELEVANT_SCORE_FLOOR = 0.55

export interface AgentAskOptions {
  topK?: number
  rerank?: boolean
  memoryTopK?: number
  /** 写操作前向用户确认；不提供视为拒绝 */
  confirmTool?: (request: { name: string; args: Record<string, unknown> }) => Promise<boolean>
  signal?: AbortSignal
}

export interface PersonalAgentDeps {
  config: AppConfig
  chat: ChatModel
  retriever: Retriever
  embedder: Embedder
  sessions: SessionStore
  memory: MemoryIndex
  /** 统一工具箱（宿主工具 + MCP 工具）；为空表示不接入外部工具 */
  toolbox?: Toolbox
  /** 技能注册表与路由（按场景动态加载提示词与流程） */
  skillRouter?: SkillRouter
  /** 仅供界面展示连接状态 */
  registry?: McpRegistry
}

interface PreparedTurn {
  session: Session
  createdSession: boolean
  question: string
  userTurn: ChatTurn
  compressed: number
  memories: MemoryHit[]
  hits: Hit[]
  context: AgentContextResult
  warnings: string[]
  startedAt: number
  recentCount: number
  contextTokens: number
  /** 本次命中的技能与路由/改写信息 */
  skill?: SkillDefinition
  route?: SkillRoute
  rewrite?: RewriteResult
  /** 技能要求"知识库检索不到就存笔记"，且本次确实没检索到 */
  noteOnEmpty?: boolean
}

/**
 * 多查询召回融合：主查询 + 若干改写版本，用 RRF 合并。
 *
 * @param primary 主查询结果
 * @param extra 改写版本的召回结果
 * @param topK 融合后保留条数
 * @returns 融合结果
 */
function mergeMultiQuery(primary: readonly Hit[], extra: ReadonlyArray<readonly Hit[]>, topK: number): Hit[] {
  if (extra.every((list) => list.length === 0)) return primary.slice(0, topK)

  const byId = new Map<string, Hit>()
  for (const hit of [...primary, ...extra.flat()]) {
    if (!byId.has(hit.chunk.chunkId)) byId.set(hit.chunk.chunkId, hit)
  }

  const lists = [primary, ...extra]
  const fused = fuseRankedLists(
    lists.map((list) => list.map((hit) => ({ chunk: hit.chunk }))),
    lists.map((_, index) => (index === 0 ? 'primary' : `expansion-${index}`)),
    { k: 60 },
  )

  return fused.slice(0, topK).map((item) => {
    const original = byId.get(item.chunk.chunkId)
    return { chunk: item.chunk, score: item.score, scores: original?.scores ?? {} }
  })
}

/** 生成一条消息记录。 */
function makeTurn(role: ChatTurn['role'], content: string): ChatTurn {  return {
    id: `t-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    role,
    content,
    createdAt: new Date().toISOString(),
    tokens: approxTokens(content),
  }
}

/** 用首条用户消息生成会话标题。 */
function deriveTitle(question: string): string {
  return truncate(question.replace(/\s+/g, ' ').trim(), 24) || '新对话'
}

export class PersonalAgent {
  private readonly config: AppConfig
  private readonly chat: ChatModel
  private readonly retriever: Retriever
  private readonly embedder: Embedder
  private readonly sessions: SessionStore
  private readonly memory: MemoryIndex
  private readonly toolbox: Toolbox | undefined
  private readonly skillRouter: SkillRouter | undefined

  constructor(deps: PersonalAgentDeps) {
    this.config = deps.config
    this.chat = deps.chat
    this.retriever = deps.retriever
    this.embedder = deps.embedder
    this.sessions = deps.sessions
    this.memory = deps.memory
    this.toolbox = deps.toolbox
    this.skillRouter = deps.skillRouter
  }

  /** 按技能的白名单裁剪工具箱；技能没声明白名单就用全部。 */
  private selectToolbox(skill: SkillDefinition | undefined): Toolbox | undefined {
    if (!this.toolbox) return undefined
    if (skill === undefined || skill.tools.length === 0) return this.toolbox
    return this.toolbox.subset(skill.tools)
  }

  /**
   * 一次完整的多轮问答。
   *
   * @param sessionId 会话 id；为空时新建
   * @param question 用户问题
   * @param options 检索参数与中止信号
   * @returns 带会话信息的回答
   */
  async ask(sessionId: string | undefined, question: string, options: AgentAskOptions = {}): Promise<AgentAnswer> {
    const prepared = await this.prepare(sessionId, question, options)
    const toolbox = this.selectToolbox(prepared.skill)

    if (toolbox?.hasTools === true) {
      const result = await this.runTools(prepared, toolbox, options)
      const finished = await this.finalize(prepared, result.text, result.usage, result)
      return this.maybeSaveNote(prepared, finished, options)
    }

    const completion = await this.chat.complete(prepared.context.messages, {
      thinking: this.config.thinking,
      signal: options.signal,
    })
    const finished = await this.finalize(prepared, completion.text, completion.usage, {
      reasoning: completion.reasoning,
    })
    return this.maybeSaveNote(prepared, finished, options)
  }

  /**
   * 流式多轮问答。
   *
   * 有工具时走非流式工具循环：中间过程以 tool 事件推送，最终回答一次性给出。
   *
   * @param sessionId 会话 id；为空时新建
   * @param question 用户问题
   * @param options 检索参数与中止信号
   */
  async *askStream(
    sessionId: string | undefined,
    question: string,
    options: AgentAskOptions = {},
  ): AsyncGenerator<AgentEvent, void, void> {
    const prepared = await this.prepare(sessionId, question, options)
    yield {
      type: 'session',
      sessionId: prepared.session.id,
      title: prepared.session.title,
      created: prepared.createdSession,
    }
    yield { type: 'memory', trace: this.describeMemory(prepared) }
    const skillInfo = this.describeSkill(prepared)
    if (skillInfo !== undefined) yield { type: 'skill', skill: skillInfo }
    yield { type: 'retrieved', retrieved: toRetrievedDocs(prepared.context.items, new Set()) }

    const toolbox = this.selectToolbox(prepared.skill)
    if (toolbox?.hasTools === true) {
      let toolResult: ToolLoopResult | undefined
      let streamed = ''
      for await (const event of runToolLoop({
        chat: this.chat,
        messages: prepared.context.messages,
        toolbox,
        thinking: this.config.thinking,
        streaming: true,
        confirmTool: options.confirmTool,
        signal: options.signal,
      })) {
        if (event.type === 'tool') yield { type: 'tool', call: event.call }
        else if (event.type === 'reasoning') yield { type: 'thinking', text: event.text }
        else if (event.type === 'delta') {
          streamed += event.text
          yield { type: 'delta', text: event.text }
        } else toolResult = event.result
      }
      if (!toolResult) throw new Error('工具循环没有返回结果')
      const answer = streamed.length > 0 ? streamed : toolResult.text
      const result = await this.finalize(prepared, answer, toolResult.usage, toolResult)
      const withNote = await this.maybeSaveNote(prepared, result, options)
      // 宿主代存笔记时补推一条工具事件，前端才能显示"内置 · write_note"
      const before = result.toolCalls?.length ?? 0
      for (const call of (withNote.toolCalls ?? []).slice(before)) yield { type: 'tool', call }
      yield { type: 'final', result: withNote }
      return
    }

    let text = ''
    let reasoning = ''
    let usage: ChatUsage = { promptTokens: 0, completionTokens: 0 }
    for await (const event of this.chat.stream(prepared.context.messages, {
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

    const finalized = await this.finalize(prepared, text, usage, { reasoning })
    const withNote = await this.maybeSaveNote(prepared, finalized, options)
    const before = finalized.toolCalls?.length ?? 0
    for (const call of (withNote.toolCalls ?? []).slice(before)) yield { type: 'tool', call }
    yield { type: 'final', result: withNote }
  }

  /** 跑完工具循环并拿到最终结果。 */
  private async runTools(
    prepared: PreparedTurn,
    toolbox: Toolbox,
    options: AgentAskOptions,
  ): Promise<ToolLoopResult> {
    let result: ToolLoopResult | undefined
    for await (const event of runToolLoop({
      chat: this.chat,
      messages: prepared.context.messages,
      toolbox,
      thinking: this.config.thinking,
      confirmTool: options.confirmTool,
      signal: options.signal,
    })) {
      if (event.type === 'done') result = event.result
    }
    if (!result) throw new Error('工具循环没有返回结果')
    return result
  }

  /** 加载/新建会话，并完成压缩、记忆召回、知识召回与上下文组装。 */
  private async prepare(
    sessionId: string | undefined,
    question: string,
    options: AgentAskOptions,
  ): Promise<PreparedTurn> {
    const startedAt = Date.now()
    const trimmed = question.trim()
    if (trimmed.length === 0) throw new Error('问题不能为空')

    let session: Session | null = sessionId ? await this.sessions.load(sessionId) : null
    const createdSession = session === null
    session = session ?? this.sessions.create()
    if (session.turns.length === 0) session.title = deriveTitle(trimmed)

    const userTurn = makeTurn('user', trimmed)
    session.turns.push(userTurn)

    const warnings: string[] = []

    // 1) 超预算就压缩旧消息（最近若干条永远保留原文）
    let compressed = 0
    try {
      const result = await compressSession({
        session,
        chat: this.chat,
        budgetTokens: this.config.agent.memoryBudgetTokens,
        recentTurns: this.config.agent.recentTurns,
        signal: options.signal,
      })
      if (result.compressedTurns > 0) {
        session.summary = result.summary
        session.summaryUpTo = result.summaryUpTo
        session.stats.compressions += 1
        compressed = result.compressedTurns
      }
    } catch (error) {
      // 压缩失败不该让整次问答失败：降级为"不压缩"，并提示用户
      warnings.push(`历史压缩失败，本轮保留原文：${error instanceof Error ? error.message : String(error)}`)
    }

    const recent = session.turns.slice(session.summaryUpTo)
    const recentIds = new Set(recent.map((turn) => turn.id))

    // 2) 技能路由：先判断这是什么场景（概念问答？最新消息？）
    let route: SkillRoute | null = null
    if (this.skillRouter !== undefined) {
      try {
        route = await this.skillRouter.route(trimmed, options.signal)
      } catch (error) {
        warnings.push(`技能路由失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const skill = route?.skill

    // 3) 查询改写与扩展（技能开启时）：把指代补全、生成其它说法
    let rewrite: RewriteResult | undefined
    if (skill?.retrieval.rewrite === true) {
      rewrite = await rewriteQuery({
        chat: this.chat,
        question: trimmed,
        recent: recent.slice(0, -1),
        signal: options.signal,
      })
    }
    const searchQuery = rewrite?.rewritten ?? trimmed

    // 4) 按需召回相关历史记忆（排除最近窗口里的内容，避免重复注入）
    const memoryTopK = options.memoryTopK ?? this.config.agent.memoryTopK
    let memories: MemoryHit[] = []
    try {
      memories = await this.memory.search(searchQuery, memoryTopK, {
        sessionId: this.config.agent.memoryScope === 'session' ? session.id : undefined,
        excludeTurnIds: recentIds,
      })
      // 阈值只在显式配置为正数时生效：0 表示"不过滤"，否则负相似度也会被误杀
      if (this.config.agent.memoryMinScore > 0) {
        memories = memories.filter((hit) => hit.score >= this.config.agent.memoryMinScore)
      }
    } catch (error) {
      warnings.push(`历史记忆检索失败：${error instanceof Error ? error.message : String(error)}`)
    }

    // 5) 知识库召回（技能可以关掉知识库，例如"最新消息"场景走联网搜索）
    const useKb = skill?.retrieval.kb !== false
    let hits: Hit[] = []
    if (useKb) {
      const mode = skill?.retrieval.hybrid === false ? 'dense' : 'hybrid'
      const rerank = options.rerank ?? skill?.retrieval.rerank ?? this.config.rerank
      const primary = await this.retriever.search(searchQuery, {
        topK: options.topK,
        rerank,
        mode,
        signal: options.signal,
      })
      hits = primary

      // 多查询扩展：每个改写版本各召回一次，用 RRF 融合（只取前几条，控制成本）
      const expansions = rewrite?.expansions.slice(0, 2) ?? []
      if (expansions.length > 0) {
        const extra = await Promise.all(
          expansions.map(async (query) => {
            try {
              return await this.retriever.search(query, { topK: 5, mode, signal: options.signal })
            } catch (error) {
              // 单条扩展召回失败不影响主流程
              log.debug(`扩展查询召回失败：${error instanceof Error ? error.message : String(error)}`)
              return []
            }
          }),
        )
        hits = mergeMultiQuery(hits, extra, options.topK ?? this.config.topK)
      }
    }

    // 6) 判断知识库到底"有没有东西"：没命中，或最相近段落也低于相关性下限
    const bestDense = hits.reduce((best, hit) => Math.max(best, hit.scores.dense ?? 0), 0)
    const kbRelevant = hits.length > 0 && bestDense >= RELEVANT_SCORE_FLOOR
    // 技能要求"检索不到就存笔记"时，不把不相关的段落塞进上下文（免得模型硬凑引用）
    const noteOnEmpty = skill?.noteOnEmpty === true && useKb && !kbRelevant
    if (noteOnEmpty) hits = []

    // 7) 工具可用性约束 + 检索不到时的"详细回答并存笔记"指令
    const constraints: string[] = []
    if (skill !== undefined && skill.tools.length > 0) {
      const toolset = this.selectToolbox(skill)
      if (toolset?.hasTools !== true) {
        warnings.push(`技能「${skill.name}」需要的工具当前不可用：${skill.tools.join('、')}`)
        constraints.push(
          '当前没有可用的搜索工具。不要编造最新消息、不要虚构出处或链接；直接告诉用户无法获取实时信息，并建议检查 MCP 服务是否启动。',
        )
      }
    }
    if (noteOnEmpty) {
      constraints.push(
        [
          '【知识库检索结果：无】本次没有从知识库检索到与该问题相关的内容，不要标注任何 [n] 编号。',
          '处理方式：',
          '1. 用你自己的知识给出详细、准确的回答：是什么 → 解决什么问题 → 怎么工作 → 常见坑 / 什么时候不该用；不确定的细节（版本号、日期）不要编造。',
          '2. 回答之后必须调用 write_note 工具保存一条笔记：',
          '   - title：问题中的主要技术名词（例如「ReAct」「多智能体编排」「工具调用」），只要名词，不要整句；',
          '   - content：你刚才给出的详细回答全文。',
          '3. 最后用一句话告诉用户笔记的标题与保存路径。',
        ].join('\n'),
      )
    }

    // 8) 统一编号组装上下文（当前问题单独作为最后一条 user 消息）
    const toolSources =
      this.toolbox?.sources
        .filter((source) => source.status === 'connected' && source.tools.length > 0)
        .map((source) => ({
          name: source.name,
          kind: source.kind,
          tools: source.tools.map((tool) => tool.qualifiedName),
        })) ?? []

    const context = buildAgentMessages(trimmed, {
      summary: session.summary,
      memories,
      hits,
      recent: recent.slice(0, -1),
      toolSources,
      ...(skill ? { skill: { name: skill.name, body: skill.body } } : {}),
      ...(constraints.length > 0 ? { constraints } : {}),
    })

    const contextTokens =
      approxTokens(session.summary) +
      recent.reduce((sum, turn) => sum + turn.tokens, 0) +
      memories.reduce((sum, hit) => sum + hit.entry.tokens, 0)

    return {
      session,
      createdSession,
      question: trimmed,
      userTurn,
      compressed,
      memories,
      hits,
      context,
      warnings: [...warnings, ...context.warnings],
      startedAt,
      recentCount: recent.length,
      contextTokens,
      ...(skill ? { skill } : {}),
      ...(route ? { route } : {}),
      ...(rewrite ? { rewrite } : {}),
      ...(noteOnEmpty ? { noteOnEmpty: true } : {}),
    }
  }

  /** 校验引用、写回会话、把这次交流存入记忆库。 */
  private async finalize(
    prepared: PreparedTurn,
    answerText: string,
    usage: ChatUsage,
    extra?: { toolCalls?: ToolCallSummary[]; warnings?: string[]; reasoning?: string },
  ): Promise<AgentAnswer> {
    const raw = answerText.trim()
    const parsed = parseCitations(raw, prepared.context.items.length)
    const warnings = [...prepared.warnings, ...(extra?.warnings ?? [])]

    if (parsed.droppedIndices.length > 0) {
      warnings.push(
        `答案引用了不存在的编号 ${parsed.droppedIndices.map((index) => `[${index}]`).join('')}，已移除`,
      )
    }
    // 拒答、纯工具回答、以及"知识库根本没召回到相关内容"时，不该提示缺少引用
    const usedTools = (extra?.toolCalls?.length ?? 0) > 0
    const bestDenseScore = prepared.hits.reduce((best, hit) => Math.max(best, hit.scores.dense ?? 0), 0)
    const knowledgeSeemsRelevant = bestDenseScore >= RELEVANT_SCORE_FLOOR
    if (
      parsed.citedIndices.length === 0 &&
      raw.length > 0 &&
      !usedTools &&
      knowledgeSeemsRelevant &&
      !looksLikeRefusal(parsed.text)
    ) {
      warnings.push('答案没有标注任何引用来源，结论可能缺少依据')
    }

    const citedSet = new Set(parsed.citedIndices)
    const references = buildReferences(parsed.citedIndices, prepared.context.items)
    const retrieved = toRetrievedDocs(prepared.context.items, citedSet)
    const skillInfo = this.describeSkill(prepared)

    const assistantTurn = makeTurn('assistant', parsed.text.length > 0 ? parsed.text : raw)
    prepared.session.turns.push(assistantTurn)
    prepared.session.updatedAt = new Date().toISOString()
    prepared.session.stats.promptTokens += usage.promptTokens
    prepared.session.stats.completionTokens += usage.completionTokens

    await this.sessions.save(prepared.session)

    // 这次交流立即进记忆库；等它被压缩出最近窗口后才会被"按需检索"到
    try {
      await this.memory.add([
        {
          id: `m-${prepared.userTurn.id}`,
          sessionId: prepared.session.id,
          sessionTitle: prepared.session.title,
          createdAt: prepared.userTurn.createdAt,
          turnIds: [prepared.userTurn.id, assistantTurn.id],
          text: `用户：${prepared.question}\n助理：${assistantTurn.content}`,
          tokens: prepared.userTurn.tokens + assistantTurn.tokens,
        },
      ])
    } catch (error) {
      warnings.push(`本轮内容未能写入长期记忆：${error instanceof Error ? error.message : String(error)}`)
      log.warn(`记忆写入失败：${error instanceof Error ? error.message : String(error)}`)
    }

    return {
      question: prepared.question,
      answer: parsed.text.length > 0 ? parsed.text : raw,
      references,
      retrieved,
      memory: this.describeMemory(prepared),
      warnings,
      stats: {
        retriever: this.retriever.name,
        retrieved: prepared.context.items.length,
        cited: references.length,
        latencyMs: Date.now() - prepared.startedAt,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
      },
      sessionId: prepared.session.id,
      sessionTitle: prepared.session.title,
      createdSession: prepared.createdSession,
      ...(extra?.toolCalls && extra.toolCalls.length > 0 ? { toolCalls: extra.toolCalls } : {}),
      ...(extra?.reasoning !== undefined && extra.reasoning.length > 0 ? { thinking: extra.reasoning } : {}),
      ...(skillInfo !== undefined ? { skill: skillInfo } : {}),
      ...(prepared.noteOnEmpty === true ? { noteRequested: true } : {}),
    }
  }

  /**
   * 技能要求"知识库检索不到就存笔记"时，由宿主代模型执行 write_note。
   *
   * 模型不一定会主动调用工具（实测 qwen-plus 常常只回答不调），所以这里做兜底：
   * 答案够长、模型没自己存过、工具可用，就提取技术名词写一条笔记（写操作仍走用户确认）。
   *
   * @param prepared 本轮准备结果（含技能与 noteOnEmpty 标记）
   * @param result 已生成的回答
   * @param options 确认回调与中止信号
   * @returns 带 note 信息的回答
   */
  private async maybeSaveNote(
    prepared: PreparedTurn,
    result: AgentAnswer,
    options: AgentAskOptions,
  ): Promise<AgentAnswer> {
    if (prepared.noteOnEmpty !== true) return result
    // 拒答、太短的答案不值得存
    if (result.answer.length < 120) return result
    if ((result.toolCalls ?? []).some((call) => call.name === 'write_note' && call.ok)) return result

    const toolbox = this.selectToolbox(prepared.skill)
    if (!toolbox || !toolbox.tools.some((tool) => tool.function.name === 'write_note')) return result

    const term = await extractNoteTerm({ chat: this.chat, question: prepared.question, signal: options.signal })
    const args = { title: term, content: result.answer }
    const started = Date.now()

    if (toolbox.needsConfirmation('write_note')) {
      const approved = options.confirmTool !== undefined ? await options.confirmTool({ name: 'write_note', args }) : false
      if (!approved) return { ...result, note: { term, ok: false, error: '用户拒绝保存' } }
    }

    const outcome = await toolbox.call('write_note', args, { signal: options.signal })
    const summary: ToolCallSummary = {
      round: 0,
      name: 'write_note',
      args,
      ok: outcome.ok,
      preview: truncate(outcome.text.replace(/\s+/g, ' '), 200),
      durationMs: Date.now() - started,
    }

    return {
      ...result,
      toolCalls: [...(result.toolCalls ?? []), summary],
      note: { term, ok: outcome.ok, ...(outcome.ok ? {} : { error: outcome.text }) },
    }
  }

  /** 生成给前端的技能追踪信息。 */
  private describeSkill(prepared: PreparedTurn): NonNullable<AgentAnswer['skill']> | undefined {
    if (prepared.skill === undefined) return undefined
    return {
      id: prepared.skill.id,
      name: prepared.skill.name,
      reason: prepared.route?.reason ?? '默认技能',
      matched: prepared.route?.matched ?? [],
      kb: prepared.skill.retrieval.kb,
      rerank: prepared.skill.retrieval.rerank,
      ...(prepared.rewrite ? {
        rewritten: prepared.rewrite.rewritten,
        expansions: prepared.rewrite.expansions,
        intent: prepared.rewrite.intent,
      } : {}),
    }
  }

  /** 生成给前端的记忆追踪信息。 */
  private describeMemory(prepared: PreparedTurn): MemoryTrace {
    return {
      summary: prepared.session.summary,
      summaryUpTo: prepared.session.summaryUpTo,
      compressedThisTurn: prepared.compressed,
      retrieved: prepared.memories.map((hit) => ({
        id: hit.entry.id,
        sessionTitle: hit.entry.sessionTitle,
        createdAt: hit.entry.createdAt,
        snippet: truncate(hit.entry.text.replace(/\s+/g, ' '), 260),
        score: hit.score,
      })),
      recentTurns: Math.max(0, prepared.recentCount - 1),
      contextTokens: prepared.contextTokens,
    }
  }
}
