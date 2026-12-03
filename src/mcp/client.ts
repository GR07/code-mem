/**
 * MCP 客户端：一条连接对应一个 MCP 服务器。
 *
 * 负责 JSON-RPC 的请求/响应配对、超时与错误转换，以及 MCP 握手流程：
 *   1. 发 `initialize`
 *   2. 收结果（协议版本、能力、服务器信息）
 *   3. 发 `notifications/initialized`
 * 之后才能真正 `tools/list`。
 */

import type {
  JsonRpcId,
  JsonRpcMessage,
  McpInitializeResult,
  McpResource,
  McpResourceContents,
  McpTool,
  McpToolResult,
} from './protocol.ts'
import { isResponse, resourceContentsToText } from './protocol.ts'
import type { MessageTransport } from './transport.ts'

/** 客户端协议版本（跟随 MCP 规范日期）。 */
export const PROTOCOL_VERSION = '2025-06-18'

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface McpClientOptions {
  /** 服务器名称，用于日志与错误信息 */
  name: string
  /** 单次请求超时，默认 20 秒 */
  timeoutMs?: number
  /** 客户端标识 */
  clientInfo?: { name: string; version: string }
}

export class McpClient {
  readonly name: string
  private readonly transport: MessageTransport
  private readonly timeoutMs: number
  private readonly clientInfo: { name: string; version: string }
  private readonly pending = new Map<JsonRpcId, PendingRequest>()
  private nextId = 1
  private closed = false
  private closeReason: string | undefined
  private serverInfo: { name?: string; version?: string } = {}
  private capabilities: Record<string, unknown> = {}

  constructor(transport: MessageTransport, options: McpClientOptions) {
    this.transport = transport
    this.name = options.name
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.clientInfo = options.clientInfo ?? { name: 'codemem-agent', version: '0.1.0' }

    transport.setHandlers({
      onMessage: (message) => this.handleMessage(message),
      onClose: (reason) => this.handleClose(reason ?? '传输关闭'),
    })
  }

  /** 服务器在 initialize 里宣告的能力。 */
  get serverCapabilities(): Record<string, unknown> {
    return this.capabilities
  }

  /** 服务器自报的名字与版本。 */
  get server(): { name?: string; version?: string } {
    return this.serverInfo
  }

  /**
   * 完成 MCP 握手。
   *
   * @returns 服务器的 initialize 响应
   */
  async initialize(): Promise<McpInitializeResult> {
    const result = (await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {}, resources: {} },
      clientInfo: this.clientInfo,
    })) as McpInitializeResult

    this.capabilities = result.capabilities ?? {}
    this.serverInfo = result.serverInfo ?? {}

    // 按规范回一个 initialized 通知，服务器才认为会话建立完成
    this.transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    return result
  }

  /**
   * 动态发现服务器提供的工具。
   *
   * @returns 工具列表（已合并分页）
   */
  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = []
    let cursor: string | undefined

    do {
      const page = (await this.request('tools/list', cursor === undefined ? {} : { cursor })) as {
        tools?: McpTool[]
        nextCursor?: string
      }
      tools.push(...(page.tools ?? []))
      cursor = page.nextCursor
    } while (cursor !== undefined && cursor.length > 0)

    return tools
  }

  /**
   * 调用一个工具。
   *
   * @param name 工具名（不加命名空间）
   * @param args 参数对象
   * @returns 工具返回内容
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    return (await this.request('tools/call', { name, arguments: args })) as McpToolResult
  }

  /**
   * 动态发现服务器提供的数据源（resources）。
   *
   * @returns 资源列表
   */
  async listResources(): Promise<McpResource[]> {
    const resources: McpResource[] = []
    let cursor: string | undefined

    do {
      const page = (await this.request('resources/list', cursor === undefined ? {} : { cursor })) as {
        resources?: McpResource[]
        nextCursor?: string
      }
      resources.push(...(page.resources ?? []))
      cursor = page.nextCursor
    } while (cursor !== undefined && cursor.length > 0)

    return resources
  }

  /**
   * 读取一个资源的内容（纯文本）。
   *
   * @param uri 资源 uri
   * @returns 资源文本
   */
  async readResource(uri: string): Promise<string> {
    const payload = (await this.request('resources/read', { uri })) as McpResourceContents
    return resourceContentsToText(payload)
  }

  /** 关闭连接并拒绝所有等待中的请求。 */
  async close(): Promise<void> {
    this.handleClose('客户端主动关闭')
    await this.transport.close()
  }

  /** 发送请求并等待对应 id 的响应。 */
  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(`MCP 服务器 ${this.name} 已断开：${this.closeReason ?? '未知原因'}`))
    }

    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP 调用超时（${method}，${this.timeoutMs}ms）`))
      }, this.timeoutMs)

      this.pending.set(id, { resolve, reject, timer })

      try {
        this.transport.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** 处理来自服务器的消息：只关心响应，通知直接忽略。 */
  private handleMessage(message: JsonRpcMessage): void {
    if (!isResponse(message)) return
    const pending = this.pending.get(message.id)
    if (!pending) return

    this.pending.delete(message.id)
    clearTimeout(pending.timer)

    if (message.error) {
      pending.reject(new Error(`MCP 错误 ${message.error.code}：${message.error.message}`))
      return
    }
    pending.resolve(message.result)
  }

  /** 传输断开：拒绝所有等待中的请求。 */
  private handleClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`MCP 服务器 ${this.name} 连接中断：${reason}`))
      this.pending.delete(id)
    }
  }
}
