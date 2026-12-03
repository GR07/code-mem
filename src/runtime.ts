/**
 * 运行时装配：把配置、模型、索引、检索器、问答服务串成一个对象。
 *
 * CLI 与 HTTP 服务都通过它拿依赖，避免"命令行能跑、网页跑不起来"这类装配差异。
 */

import type { AppConfig } from './config.ts'
import { PROJECT_ROOT } from './config.ts'
import path from 'node:path'
import { AnswerService } from './answer/answerer.ts'
import { PersonalAgent } from './agent/agent.ts'
import { MemoryIndex } from './memory/memory-index.ts'
import { SessionStore } from './memory/session-store.ts'
import { McpRegistry } from './mcp/registry.ts'
import { createBuiltinTools } from './tools/builtin.ts'
import { HostToolRegistry, Toolbox } from './tools/toolbox.ts'
import { SkillRegistry } from './skills/loader.ts'
import { SkillRouter } from './skills/router.ts'
import type { ChatModel } from './llm/chat.ts'
import { createChat } from './llm/chat.ts'
import { createClient } from './llm/client.ts'
import type { Embedder } from './llm/embedder.ts'
import { createEmbedder } from './llm/embedder.ts'
import { Bm25Index } from './retrieve/bm25.ts'
import { createRetriever } from './retrieve/index.ts'
import type { Retriever } from './retrieve/types.ts'
import { VectorIndex } from './store/vector-index.ts'
import { setLogLevel } from './util/log.ts'

export interface Runtime {
  config: AppConfig
  embedder: Embedder
  chat: ChatModel
  retriever: Retriever
  answers: AnswerService
  /** 多轮会话与记忆 */
  sessions: SessionStore
  memory: MemoryIndex
  agent: PersonalAgent
  /** MCP 外部工具 */
  mcp: McpRegistry
  /** 统一工具箱（宿主内置工具 + MCP 工具） */
  toolbox: Toolbox
  /** 技能包（按场景加载提示词与流程） */
  skills: SkillRegistry
  /** 本地模式的索引；百炼模式下为空 */
  index?: VectorIndex
}

/**
 * 装配运行时。
 *
 * @param config 已校验的配置
 * @returns 可直接用于问答的运行时对象
 * @throws 本地模式下索引缺失、或索引与当前向量模型不一致时
 */
export async function createRuntime(config: AppConfig): Promise<Runtime> {
  setLogLevel(config.logLevel)

  const client = config.provider === 'dashscope' ? createClient(config) : undefined
  const embedder = createEmbedder(config, client)
  // 生成模型单独一个客户端：向量化固定走百炼，生成可以指向 DeepSeek 等其它兼容服务
  const chatClient =
    client === undefined
      ? undefined
      : createClient(config, { apiKey: config.chatApiKey, baseUrl: config.chatBaseUrl })
  const chat = createChat(config, chatClient)

  let index: VectorIndex | undefined
  let bm25: Bm25Index | undefined

  if (config.retriever === 'local') {
    const loaded = await VectorIndex.load(config.indexDir)
    if (!loaded) {
      throw new Error(
        `索引不存在：${config.indexDir}\n` +
          `请先执行 npm run ingest（默认读取 ${config.docsDir} 下的文档）。`,
      )
    }
    index = loaded
    if (loaded.manifest.embeddingModel !== embedder.model || loaded.dim !== embedder.dim) {
      throw new Error(
        `索引是用 ${loaded.manifest.embeddingModel}（${loaded.dim} 维）建的，` +
          `当前配置是 ${embedder.model}（${embedder.dim} 维）。\n` +
          '换模型或维度必须重建索引：npm run ingest -- --force',
      )
    }
    bm25 = new Bm25Index(loaded.chunks)
  }

  const retriever = createRetriever(config, { index, embedder, bm25, chat })
  const answers = new AnswerService({ retriever, chat, config })

  // 多轮会话与长期记忆：会话按 JSON 存盘，记忆走同一个本地向量库实现
  const sessions = new SessionStore(config.agent.sessionDir)
  const memory = await MemoryIndex.open(path.join(config.agent.sessionDir, '_memory'), embedder)

  // MCP 外部工具：连接失败只记录状态，不影响主流程
  const mcp = config.mcp.enabled
    ? await McpRegistry.load(config.mcp.configPath, PROJECT_ROOT)
    : new McpRegistry()

  // 宿主内置工具（读写文件、保存笔记），与 MCP 工具合并成一份工具箱
  const hostTools = new HostToolRegistry(
    config.hostTools.enabled ? createBuiltinTools({ dataDir: path.join(PROJECT_ROOT, 'data') }) : [],
  )
  const toolbox = new Toolbox({ mcp, host: hostTools })

  // 技能包：从 skills/*.md 加载，按场景路由
  const skills = config.skills.enabled ? await SkillRegistry.load(config.skills.dir) : new SkillRegistry()

  const agent = new PersonalAgent({
    config,
    chat,
    retriever,
    embedder,
    sessions,
    memory,
    toolbox,
    ...(skills.size > 0
      ? { skillRouter: new SkillRouter({ registry: skills, chat, mode: config.skills.router }) }
      : {}),
    registry: mcp,
  })

  return { config, embedder, chat, retriever, answers, sessions, memory, agent, mcp, toolbox, skills, index }
}
