/**
 * 配置：从 `.env` 与环境变量读取，集中校验，失败要吵。
 *
 * 设计取舍：
 * - 不使用 dotenv 依赖，自己解析 `.env`（格式简单，少一个依赖）；
 * - 所有可调参数都有默认值，但**非法值必须报错**而不是静默兜底，
 *   否则"向量维度改错了"这类问题会以检索质量下降的形式悄悄出现；
 * - 向量模型与维度是一对不可分割的常量，建库后改动会触发全量重建。
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { LogLevel } from './util/log.ts'

/** 项目根目录（码忆 CodeMem），用于把相对路径固定到项目内，避免受当前工作目录影响。 */
export const PROJECT_ROOT = path.resolve(import.meta.dirname, '..')

export type Provider = 'dashscope' | 'mock'
export type RetrievalMode = 'dense' | 'hybrid'
export type RetrieverKind = 'local' | 'bailian'
export type MemoryScope = 'session' | 'global'

export interface ChunkingOptions {
  /** 单块最大字符数 */
  maxChars: number
  /** 相邻块的重叠字符数 */
  overlapChars: number
  /** 小于该长度的尾块并入上一块 */
  minChars: number
}

export interface BailianOptions {
  workspaceId: string
  region: string
  indexId: string
  topK: number
  /** 完整覆盖检索地址，用于控制台给出不同端点时 */
  endpoint?: string
  /** 透传给检索接口的额外字段（该接口的 TopK/重排参数官方未完整公开） */
  extraBody: Record<string, unknown>
}

export interface McpOptions {
  /** 是否启用 MCP 外部工具 */
  enabled: boolean
  /** 服务器配置文件路径 */
  configPath: string
}

export interface HostToolsOptions {
  /** 是否启用宿主内置工具（读写文件、保存笔记） */
  enabled: boolean
  /** 写操作是否需要用户确认 */
  confirmWrites: boolean
}

export interface SkillsOptions {
  /** 是否启用技能包 */
  enabled: boolean
  /** 技能目录（*.md，frontmatter + 正文） */
  dir: string
  /** 路由方式：keyword 关键词匹配；llm 让模型判断（多一次调用） */
  router: 'keyword' | 'llm'
}

export interface AgentOptions {  /** 记忆作用域：session 只在当前会话内检索，global 可跨会话 */
  memoryScope: MemoryScope
  /** 最近多少条消息保留原文（不参与摘要） */
  recentTurns: number
  /** 历史部分（摘要 + 最近窗口）的 token 预算，超过就压缩 */
  memoryBudgetTokens: number
  /** 每轮按需召回多少条历史记忆 */
  memoryTopK: number
  /** 记忆召回的相似度下限 */
  memoryMinScore: number
  /** 会话文件目录 */
  sessionDir: string
}

export interface AppConfig {
  provider: Provider
  apiKey: string
  baseUrl: string
  embedModel: string
  embedDim: number
  embedBatch: number
  embedConcurrency: number
  chatModel: string
  /**
   * 生成模型专用的端点与密钥。
   *
   * 默认等于 baseUrl / apiKey（与向量模型共用百炼）；把 RAG_CHAT_BASE_URL 指向
   * 其它 OpenAI 兼容服务（如 DeepSeek）时，只影响生成，向量化仍走百炼。
   */
  chatBaseUrl: string
  chatApiKey: string
  /** 是否开启思考模式（模型的 reasoning_content 会一并返回并展示） */
  thinking: boolean
  temperature: number
  maxAnswerTokens: number
  chunking: ChunkingOptions
  retrievalMode: RetrievalMode
  candidates: number
  topK: number
  rerank: boolean
  rrfK: number
  minScore: number
  retriever: RetrieverKind
  bailian: BailianOptions
  agent: AgentOptions
  mcp: McpOptions
  hostTools: HostToolsOptions
  skills: SkillsOptions
  indexDir: string
  docsDir: string
  port: number
  logLevel: LogLevel
}

/** 各向量模型允许的维度。传错维度在大模型侧是硬报错，这里提前拦。 */
const DIM_CHOICES: Record<string, readonly number[]> = {
  'text-embedding-v4': [2048, 1536, 1024, 768, 512, 256, 128, 64],
  'text-embedding-v3': [1024, 768, 512, 256, 128, 64],
  'text-embedding-v2': [1536],
  'text-embedding-v1': [1536],
}

/** 各向量模型单次请求的最大条数。超了要分批发，这里用于校验配置。 */
const BATCH_LIMIT: Record<string, number> = {
  'text-embedding-v4': 10,
  'text-embedding-v3': 10,
  'text-embedding-v2': 25,
  'text-embedding-v1': 25,
}

type Env = Record<string, string | undefined>

function str(env: Env, name: string, fallback: string): string {
  const value = env[name]
  return value === undefined || value.trim() === '' ? fallback : value.trim()
}

function num(env: Env, name: string, fallback: number): number {
  const value = env[name]
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) {
    throw new Error(`环境变量 ${name} 不是合法数字：${JSON.stringify(value)}`)
  }
  return parsed
}

function bool(env: Env, name: string, fallback: boolean): boolean {
  const value = env[name]
  if (value === undefined || value.trim() === '') return fallback
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  throw new Error(`环境变量 ${name} 不是合法布尔值：${JSON.stringify(value)}（用 true/false）`)
}

function pick<T extends string>(env: Env, name: string, allowed: readonly T[], fallback: T): T {
  const value = str(env, name, fallback)
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`环境变量 ${name} 只能是 ${allowed.join(' / ')}，当前是 ${JSON.stringify(value)}`)
  }
  return value as T
}

function resolvePath(env: Env, name: string, fallback: string): string {
  const value = str(env, name, fallback)
  return path.isAbsolute(value) ? value : path.resolve(PROJECT_ROOT, value)
}

/** 读取一个 JSON 对象型环境变量，格式错误时直接报错而不是静默忽略。 */
function jsonObject(env: Env, name: string): Record<string, unknown> {
  const value = str(env, name, '')
  if (value.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`环境变量 ${name} 必须是 JSON 对象，例如 {"dense_similarity_top_k":20}（${message}）`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`环境变量 ${name} 必须是 JSON 对象，当前是 ${typeof parsed}`)
  }
  return parsed as Record<string, unknown>
}

/**
 * 读取 `.env` 到 `process.env`（已存在的变量不覆盖）。
 *
 * 自己实现而不依赖 `node --env-file`，是为了让任何工作目录下跑 `npm run`
 * 都能读到同一份配置。
 *
 * @param file 配置文件路径，默认项目根目录的 `.env`
 */
export function loadDotEnv(file: string = path.join(PROJECT_ROOT, '.env')): void {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined
    if (code === 'ENOENT') return
    throw error
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    const current = process.env[key]
    if (current === undefined || current === '') process.env[key] = value
  }
}

/**
 * 解析配置并校验。
 *
 * @param env 环境变量表，默认 `process.env`
 * @returns 校验通过的配置
 * @throws 配置缺失或非法时抛出中文错误，直接说明改哪个变量
 */
export function parseConfig(env: Env = process.env): AppConfig {
  const provider = pick(env, 'RAG_PROVIDER', ['dashscope', 'mock'] as const, 'dashscope')
  const embedModel = str(env, 'RAG_EMBED_MODEL', 'text-embedding-v4')

  const allowedDims = DIM_CHOICES[embedModel]
  const embedDim = num(env, 'RAG_EMBED_DIM', allowedDims?.[2] ?? 1024)
  if (allowedDims && !allowedDims.includes(embedDim)) {
    throw new Error(
      `模型 ${embedModel} 不支持 ${embedDim} 维，可选：${allowedDims.join(' / ')}。请修改 RAG_EMBED_DIM。`,
    )
  }

  const batchLimit = BATCH_LIMIT[embedModel] ?? 10
  const embedBatch = num(env, 'RAG_EMBED_BATCH', Math.min(10, batchLimit))
  if (embedBatch > batchLimit) {
    throw new Error(`模型 ${embedModel} 单次最多 ${batchLimit} 条文本，RAG_EMBED_BATCH=${embedBatch} 超限。`)
  }

  const chunking: ChunkingOptions = {
    maxChars: num(env, 'RAG_CHUNK_CHARS', 700),
    overlapChars: num(env, 'RAG_CHUNK_OVERLAP', 120),
    minChars: num(env, 'RAG_CHUNK_MIN_CHARS', 120),
  }
  if (chunking.maxChars < 100) throw new Error('RAG_CHUNK_CHARS 太小（建议 400–1200），当前小于 100。')
  if (chunking.overlapChars < 0 || chunking.overlapChars >= chunking.maxChars) {
    throw new Error('RAG_CHUNK_OVERLAP 必须 >= 0 且小于 RAG_CHUNK_CHARS。')
  }

  const candidates = num(env, 'RAG_CANDIDATES', 30)
  const topK = num(env, 'RAG_TOP_K', 3)
  if (topK <= 0) throw new Error('RAG_TOP_K 必须大于 0。')
  if (candidates < topK) throw new Error('RAG_CANDIDATES 必须 >= RAG_TOP_K。')

  const apiKey = str(env, 'DASHSCOPE_API_KEY', '')
  const baseUrl = str(env, 'DASHSCOPE_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1')

  // 生成模型可以单独指向另一家 OpenAI 兼容服务（例如 DeepSeek），向量仍留在百炼。
  // 不填 RAG_CHAT_BASE_URL 时与向量模型共用同一个客户端，行为与之前一致。
  const chatBaseUrl = str(env, 'RAG_CHAT_BASE_URL', baseUrl)
  const chatApiKey =
    str(env, 'RAG_CHAT_API_KEY', '') ||
    (/deepseek/i.test(chatBaseUrl) ? str(env, 'DEEPSEEK_API_KEY', '') : apiKey)

  const config: AppConfig = {
    provider,
    apiKey,
    baseUrl,
    embedModel,
    embedDim,
    embedBatch,
    embedConcurrency: num(env, 'RAG_EMBED_CONCURRENCY', 2),
    chatModel: str(env, 'RAG_CHAT_MODEL', 'qwen-plus'),
    chatBaseUrl,
    chatApiKey,
    thinking: bool(env, 'RAG_THINKING', true),
    temperature: num(env, 'RAG_TEMPERATURE', 0.2),
    maxAnswerTokens: num(env, 'RAG_MAX_ANSWER_TOKENS', 1200),
    chunking,
    retrievalMode: pick(env, 'RAG_RETRIEVAL_MODE', ['dense', 'hybrid'] as const, 'hybrid'),
    candidates,
    topK,
    rerank: bool(env, 'RAG_RERANK', false),
    rrfK: num(env, 'RAG_RRF_K', 60),
    minScore: num(env, 'RAG_MIN_SCORE', 0),
    retriever: pick(env, 'RAG_RETRIEVER', ['local', 'bailian'] as const, 'local'),
    bailian: {
      workspaceId: str(env, 'BAILIAN_WORKSPACE_ID', ''),
      region: str(env, 'BAILIAN_REGION', 'cn-beijing'),
      indexId: str(env, 'BAILIAN_INDEX_ID', ''),
      topK: num(env, 'BAILIAN_TOP_K', 6),
      endpoint: str(env, 'BAILIAN_ENDPOINT', '') || undefined,
      extraBody: jsonObject(env, 'BAILIAN_EXTRA_BODY'),
    },
    agent: {
      memoryScope: pick(env, 'AGENT_MEMORY_SCOPE', ['session', 'global'] as const, 'session'),
      recentTurns: num(env, 'AGENT_RECENT_TURNS', 6),
      memoryBudgetTokens: num(env, 'AGENT_MEMORY_BUDGET', 2400),
      memoryTopK: num(env, 'AGENT_MEMORY_TOP_K', 3),
      memoryMinScore: num(env, 'AGENT_MEMORY_MIN_SCORE', 0.25),
      sessionDir: resolvePath(env, 'AGENT_SESSION_DIR', '.agent-sessions'),
    },
    mcp: {
      enabled: bool(env, 'MCP_ENABLED', true),
      configPath: resolvePath(env, 'MCP_CONFIG', 'mcp.json'),
    },
    hostTools: {
      enabled: bool(env, 'AGENT_HOST_TOOLS', true),
      confirmWrites: bool(env, 'AGENT_CONFIRM_WRITES', true),
    },
    skills: {
      enabled: bool(env, 'AGENT_SKILLS', true),
      dir: resolvePath(env, 'AGENT_SKILLS_DIR', 'skills'),
      router: pick(env, 'AGENT_SKILL_ROUTER', ['keyword', 'llm'] as const, 'keyword'),
    },
    indexDir: resolvePath(env, 'RAG_INDEX_DIR', '.rag-index'),
    docsDir: resolvePath(env, 'RAG_DOCS_DIR', 'data/docs'),
    port: num(env, 'PORT', 7801),
    logLevel: pick(env, 'RAG_LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, 'info'),
  }

  validate(config)
  return config
}

/**
 * 校验那些"能启动但一定会出错"的组合，尽早抛错并给出改法。
 *
 * @param config 待校验的配置（就地检查，不修改）
 */
export function validate(config: AppConfig): void {
  const problems: string[] = []

  if (config.provider === 'dashscope' && config.apiKey.length === 0) {
    problems.push('缺少 DASHSCOPE_API_KEY：把 `.env.example` 复制成 `.env`，填入百炼控制台创建的 API Key。')
  }
  if (config.provider === 'dashscope' && !/^https?:\/\//.test(config.baseUrl)) {
    problems.push(`DASHSCOPE_BASE_URL 必须以 http(s):// 开头，当前是 ${config.baseUrl}`)
  }
  if (config.provider === 'dashscope' && !/^https?:\/\//.test(config.chatBaseUrl)) {
    problems.push(`RAG_CHAT_BASE_URL 必须以 http(s):// 开头，当前是 ${config.chatBaseUrl}`)
  }
  if (config.provider === 'dashscope' && config.chatApiKey.length === 0) {
    problems.push(
      '缺少生成模型的 API Key：设置 RAG_CHAT_API_KEY，或让它回退到 DASHSCOPE_API_KEY / DEEPSEEK_API_KEY。',
    )
  }
  if (config.retriever === 'bailian') {
    if (config.bailian.workspaceId.length === 0) {
      problems.push('RAG_RETRIEVER=bailian 时需要 BAILIAN_WORKSPACE_ID（控制台「业务空间」里的 llm-xxxx 形式 ID）。')
    }
    if (config.bailian.indexId.length === 0) {
      problems.push('RAG_RETRIEVER=bailian 时需要 BAILIAN_INDEX_ID（知识库 ID）。')
    }
    if (config.provider !== 'dashscope') {
      problems.push('RAG_RETRIEVER=bailian 需要真实 API Key，不能和 RAG_PROVIDER=mock 同时使用。')
    }
  }
  if (config.embedConcurrency < 1) problems.push('RAG_EMBED_CONCURRENCY 至少为 1。')
  if (config.agent.recentTurns < 2) problems.push('AGENT_RECENT_TURNS 至少为 2（否则没有对话上下文）。')
  if (config.agent.memoryBudgetTokens < 400) {
    problems.push('AGENT_MEMORY_BUDGET 太小（建议 1500–4000），当前小于 400。')
  }
  if (config.agent.memoryTopK < 0) problems.push('AGENT_MEMORY_TOP_K 不能为负数。')

  if (problems.length > 0) {
    throw new Error(`配置有问题：\n  - ${problems.join('\n  - ')}`)
  }
}

/**
 * 加载 `.env` 后解析配置，是 CLI 与服务的统一入口。
 *
 * @param overrides 可选覆盖（例如测试里强制 provider=mock）
 * @returns 校验通过的配置
 */
export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  loadDotEnv()
  return { ...parseConfig(process.env), ...overrides }
}
