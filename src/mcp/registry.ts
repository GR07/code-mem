/**
 * MCP 注册表：管理多个 MCP 服务器，把它们的工具聚合成模型可调用的函数。
 *
 * 一次 `load()` 完成：读配置 → 逐个连接 → 握手 → 动态发现工具与资源。
 * 单个服务器失败不会影响其它服务器（记录状态，继续启动）。
 *
 * 工具名统一加命名空间 `${服务器}__${工具}`，避免不同服务器重名。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { McpClient } from './client.ts'
import type { McpResource } from './protocol.ts'
import { toolResultToText } from './protocol.ts'
import { StdioTransport, createInProcessTransport } from './transport.ts'
import type { MessageTransport } from './transport.ts'
import { exists } from '../util/fs.ts'
import { log } from '../util/log.ts'

/** 单个服务器配置。 */
export interface McpServerConfig {
  /** stdio：启动子进程；inprocess：动态加载模块（内置工具服务器） */
  transport: 'stdio' | 'inprocess'
  /** stdio 传输用：可执行文件 */
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  /** inprocess 传输用：模块路径（相对项目根），模块需导出 createServer(transport) */
  module?: string
  enabled?: boolean
  timeoutMs?: number
}

/** 配置文件里允许的原始写法（兼容多种客户端约定）。 */
export interface RawServerConfig {
  transport?: 'stdio' | 'inprocess'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  module?: string
  enabled?: boolean
  /** Claude Desktop 风格的关闭开关 */
  disabled?: boolean
  timeoutMs?: number
}

/**
 * 配置文件。
 *
 * 同时支持两种写法：
 * - `servers`：本项目原生（可声明 transport/module/enabled）；
 * - `mcpServers`：Claude Desktop / Cursor 等客户端通用的写法（command 即 stdio）。
 */
export interface McpConfigFile {
  servers?: Record<string, RawServerConfig>
  mcpServers?: Record<string, RawServerConfig>
}

/**
 * 展开字符串里的 `${VAR}` 引用。
 *
 * 密钥这类东西放 `.env`、配置里只写引用，避免把 API Key 写进会被 git 跟踪的文件。
 *
 * @param value 原始字符串
 * @param where 出错时提示的位置（服务器名）
 * @returns 展开后的字符串
 * @throws 引用的环境变量没有设置时
 */
export function expandEnv(value: string, where: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match: string, name: string) => {
    const replacement = process.env[name]
    if (replacement === undefined || replacement.length === 0) {
      throw new Error(`${where} 引用了环境变量 ${name}，但它没有设置（请写进 .env）`)
    }
    return replacement
  })
}

/**
 * 把原始配置规范化：推断传输类型、展开环境变量、处理 enabled/disabled。
 *
 * @param name 服务器名
 * @param raw 配置原文
 * @returns 规范化后的配置
 * @throws 既没有 command 也没有 module，或引用了未设置的环境变量时
 */
export function normalizeServerConfig(name: string, raw: RawServerConfig): McpServerConfig {
  const transport =
    raw.transport ?? (typeof raw.command === 'string' ? 'stdio' : typeof raw.module === 'string' ? 'inprocess' : undefined)
  if (!transport) {
    throw new Error(`MCP 服务器 ${name} 既没有 command（stdio）也没有 module（inprocess）`)
  }

  return {
    transport,
    command: typeof raw.command === 'string' ? expandEnv(raw.command, name) : undefined,
    args: raw.args?.map((arg) => expandEnv(arg, name)),
    env: raw.env === undefined
      ? undefined
      : Object.fromEntries(Object.entries(raw.env).map(([key, value]) => [key, expandEnv(value, name)])),
    cwd: typeof raw.cwd === 'string' ? expandEnv(raw.cwd, name) : undefined,
    module: typeof raw.module === 'string' ? expandEnv(raw.module, name) : undefined,
    enabled: raw.enabled !== false && raw.disabled !== true,
    timeoutMs: raw.timeoutMs,
  }
}

/** OpenAI function calling 的工具定义。 */
export interface McpToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface McpCallOutcome {
  ok: boolean
  text: string
  server: string
  tool: string
}

export interface McpServerStatus {
  name: string
  transport: string
  status: 'connected' | 'error' | 'disabled'
  error?: string
  version?: string
  tools: Array<{ name: string; qualifiedName: string; description: string }>
  resources: McpResource[]
}

interface ConnectedServer {
  name: string
  client: McpClient
  tools: Array<{ tool: { name: string; description?: string; inputSchema?: unknown }; qualifiedName: string }>
  resources: McpResource[]
}

/** 工具名合法化：OpenAI 要求 ^[a-zA-Z0-9_-]{1,64}$ */
function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
}

export class McpRegistry {
  private readonly servers: ConnectedServer[] = []
  private readonly statuses: McpServerStatus[] = []
  private readonly definitions: McpToolDefinition[] = []

  /**
   * 读取配置并连接所有启用的服务器。
   *
   * @param configPath 配置文件路径（不存在则得到空注册表）
   * @param rootDir 项目根目录，用于解析 inprocess 的模块路径
   * @returns 注册表实例
   */
  static async load(configPath: string, rootDir: string): Promise<McpRegistry> {
    const registry = new McpRegistry()

    if (!(await exists(configPath))) {
      log.debug(`未找到 MCP 配置：${configPath}，本次不加载外部工具`)
      return registry
    }

    let config: McpConfigFile
    try {
      config = JSON.parse(await readFile(configPath, 'utf8')) as McpConfigFile
    } catch (error) {
      log.warn(`MCP 配置解析失败，已跳过：${error instanceof Error ? error.message : String(error)}`)
      return registry
    }

    const entries = Object.entries({ ...(config.mcpServers ?? {}), ...(config.servers ?? {}) })
    for (const [name, raw] of entries) {
      let serverConfig: McpServerConfig
      try {
        serverConfig = normalizeServerConfig(name, raw)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log.warn(`MCP 服务器 ${name} 配置有误：${message}`)
        registry.statuses.push({
          name,
          transport: raw.transport ?? 'stdio',
          status: 'error',
          error: message,
          tools: [],
          resources: [],
        })
        continue
      }

      if (serverConfig.enabled === false) {
        registry.statuses.push({
          name,
          transport: serverConfig.transport,
          status: 'disabled',
          tools: [],
          resources: [],
        })
        continue
      }

      await registry.connect(name, serverConfig, rootDir)
    }

    return registry
  }

  /** 聚合后的工具定义（可直接传给模型）。 */
  get tools(): McpToolDefinition[] {
    return this.definitions
  }

  /** 是否有可用工具。 */
  get hasTools(): boolean {
    return this.definitions.length > 0
  }

  /** 每个服务器的连接状态与能力。 */
  get status(): McpServerStatus[] {
    return this.statuses
  }

  /**
   * 调用一个（带命名空间的）工具。
   *
   * @param qualifiedName `${服务器}__${工具}`
   * @param args 参数对象
   * @returns 调用结果（失败也会返回，由调用方决定怎么告诉模型）
   */
  async call(qualifiedName: string, args: Record<string, unknown>): Promise<McpCallOutcome> {
    const separator = qualifiedName.indexOf('__')
    if (separator <= 0) {
      return { ok: false, text: `工具名不合法：${qualifiedName}`, server: '', tool: qualifiedName }
    }
    const serverName = qualifiedName.slice(0, separator)
    const toolName = qualifiedName.slice(separator + 2)
    const server = this.servers.find((item) => item.name === serverName)
    if (!server) {
      return { ok: false, text: `没有名为 ${serverName} 的 MCP 服务器`, server: serverName, tool: toolName }
    }

    try {
      if (toolName === 'read_resource') {
        const uri = args.uri
        if (typeof uri !== 'string' || uri.length === 0) {
          return { ok: false, text: '参数 uri 必填', server: serverName, tool: toolName }
        }
        const text = await server.client.readResource(uri)
        return { ok: true, text, server: serverName, tool: toolName }
      }

      const result = await server.client.callTool(toolName, args)
      const text = toolResultToText(result)
      if (result.isError === true) {
        return { ok: false, text: text.length > 0 ? text : '工具返回错误', server: serverName, tool: toolName }
      }
      return { ok: true, text, server: serverName, tool: toolName }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn(`调用 MCP 工具失败 ${qualifiedName}：${message}`)
      return { ok: false, text: `调用失败：${message}`, server: serverName, tool: toolName }
    }
  }

  /** 关闭所有连接。 */
  async close(): Promise<void> {
    await Promise.all(this.servers.map((server) => server.client.close()))
    this.servers.length = 0
  }

  /** 连接一个服务器并发现它的工具与资源。 */
  private async connect(name: string, config: McpServerConfig, rootDir: string): Promise<void> {
    let transport: MessageTransport
    try {
      transport = await this.createTransport(config, rootDir)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn(`MCP 服务器 ${name} 启动失败：${message}`)
      this.statuses.push({ name, transport: config.transport, status: 'error', error: message, tools: [], resources: [] })
      return
    }

    const client = new McpClient(transport, { name, timeoutMs: config.timeoutMs ?? 20_000 })

    try {
      const init = await client.initialize()
      const tools = await client.listTools()

      let resources: McpResource[] = []
      if (init.capabilities && typeof init.capabilities.resources === 'object') {
        try {
          resources = await client.listResources()
        } catch (error) {
          log.debug(`MCP ${name} 的资源列表失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const registered = tools.map((tool) => ({
        tool,
        qualifiedName: `${sanitize(name)}__${sanitize(tool.name)}`,
      }))

      // 有资源时补一个合成工具，让模型能"读数据源"
      if (resources.length > 0 && !registered.some((item) => item.tool.name === 'read_resource')) {
        registered.push({
          tool: {
            name: 'read_resource',
            description: `读取 ${name} 提供的数据源内容。可用 uri：${resources.slice(0, 10).map((item) => item.uri).join('、')}`,
            inputSchema: {
              type: 'object',
              properties: { uri: { type: 'string', description: '资源 uri' } },
              required: ['uri'],
            },
          },
          qualifiedName: `${sanitize(name)}__read_resource`,
        })
      }

      this.servers.push({ name, client, tools: registered, resources })
      this.statuses.push({
        name,
        transport: config.transport,
        status: 'connected',
        version: init.serverInfo?.version,
        tools: registered.map((item) => ({
          name: item.tool.name,
          qualifiedName: item.qualifiedName,
          description: item.tool.description ?? '',
        })),
        resources,
      })

      for (const item of registered) {
        this.definitions.push({
          type: 'function',
          function: {
            name: item.qualifiedName,
            description: item.tool.description ?? `${name} 提供的工具`,
            parameters:
              typeof item.tool.inputSchema === 'object' && item.tool.inputSchema !== null
                ? (item.tool.inputSchema as Record<string, unknown>)
                : { type: 'object', properties: {} },
          },
        })
      }

      log.info(`MCP 已连接 ${name}：${tools.length} 个工具${resources.length > 0 ? `、${resources.length} 个数据源` : ''}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn(`MCP 服务器 ${name} 握手失败：${message}`)
      await client.close()
      this.statuses.push({ name, transport: config.transport, status: 'error', error: message, tools: [], resources: [] })
    }
  }

  /** 按配置创建传输。 */
  private async createTransport(config: McpServerConfig, rootDir: string): Promise<MessageTransport> {
    if (config.transport === 'inprocess') {
      if (typeof config.module !== 'string' || config.module.length === 0) {
        throw new Error('inprocess 传输需要配置 module')
      }
      const modulePath = path.isAbsolute(config.module) ? config.module : path.resolve(rootDir, config.module)
      const pair = createInProcessTransport()

      const loaded = (await import(pathToFileURL(modulePath).href)) as {
        createServer?: (transport: MessageTransport) => void
      }
      if (typeof loaded.createServer !== 'function') {
        throw new Error(`${config.module} 没有导出 createServer(transport)`)
      }

      loaded.createServer(pair.server)
      return pair.client
    }

    if (config.transport === 'stdio') {
      if (typeof config.command !== 'string' || config.command.length === 0) {
        throw new Error('stdio 传输需要配置 command')
      }
      return new StdioTransport({
        command: config.command,
        args: config.args,
        env: config.env,
        cwd: config.cwd,
      })
    }

    throw new Error(`不支持的传输类型：${String((config as { transport?: unknown }).transport)}`)
  }
}
