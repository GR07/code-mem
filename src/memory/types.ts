/**
 * 会话与记忆的类型定义。
 *
 * 三层结构：
 * - Session：一次完整对话，含未压缩的最近若干轮 + 一份滚动摘要；
 * - ChatTurn：单条消息（用户或助理）；
 * - MemoryEntry：被压缩或已完成的对话片段，进向量库后可按需检索。
 */

/** 一条对话消息。 */
export interface ChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  /** 估算 token 数，用于预算控制 */
  tokens: number
}

/** 一次会话。 */
export interface Session {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  /** 全部消息（含已被摘要覆盖的部分） */
  turns: ChatTurn[]
  /** 滚动摘要：把 summaryUpTo 之前的对话压成一段话 */
  summary: string
  /** 前多少条消息已经被摘要覆盖 */
  summaryUpTo: number
  stats: {
    /** 历史压缩了多少次 */
    compressions: number
    promptTokens: number
    completionTokens: number
  }
}

/** 会话列表项（列表页只需要这些）。 */
export interface SessionSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  turnCount: number
  hasSummary: boolean
}

/** 一条可检索的记忆。 */
export interface MemoryEntry {
  id: string
  sessionId: string
  sessionTitle: string
  createdAt: string
  /** 这条记忆覆盖的消息 id */
  turnIds: string[]
  /** 拼好的文本："用户：…\n助理：…" */
  text: string
  tokens: number
}

/** 检索命中的一条记忆。 */
export interface MemoryHit {
  entry: MemoryEntry
  score: number
}

/** 一次问答里记忆相关的产物，供前端展示。 */
export interface MemoryTrace {
  /** 本轮开始时的滚动摘要 */
  summary: string
  /** 已压缩进摘要的消息条数 */
  summaryUpTo: number
  /** 本轮新压缩掉的消息条数 */
  compressedThisTurn: number
  /** 本轮按需召回的历史片段 */
  retrieved: Array<{
    id: string
    sessionTitle: string
    createdAt: string
    snippet: string
    score: number
  }>
  /** 最近窗口里保留的原文条数 */
  recentTurns: number
  /** 历史部分（摘要 + 召回记忆 + 最近窗口）估算占用的 token */
  contextTokens: number
}
