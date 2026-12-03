/**
 * MCP 传输层：只要能把 JSON-RPC 消息送过去、把回来的消息交出去，就是一条传输。
 *
 * 提供两种实现：
 * - `stdio`：启动子进程，按行收发 JSON-RPC（MCP 官方 stdio 传输）；
 * - `inprocess`：进程内直连，用于内置工具服务器与自动化测试。
 *
 * 说明：stdio 传输依赖子进程管道。某些受限环境（例如带沙箱的运行器）会拒绝
 * `spawn` 的管道，此时连接会失败——这是环境限制，不是协议问题；换成 inprocess
 * 或在本机普通终端里运行即可。
 */

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { JsonRpcMessage } from './protocol.ts'
import { log } from '../util/log.ts'

export interface TransportHandlers {
  onMessage: (message: JsonRpcMessage) => void
  onClose?: (reason?: string) => void
}

/** 一条 MCP 传输。 */
export interface MessageTransport {
  /** 发送一条 JSON-RPC 消息 */
  send(message: JsonRpcMessage): void
  /** 注册消息处理器（每个传输只有一个消费者） */
  setHandlers(handlers: TransportHandlers): void
  /** 关闭传输 */
  close(): Promise<void>
  /** 传输名称，用于日志与错误信息 */
  readonly kind: string
}

/* ------------------------------------------------------------------ */
/* 进程内传输                                                          */
/* ------------------------------------------------------------------ */

/**
 * 创建一对直连的传输（客户端一端 + 服务端一端）。
 *
 * 用于内置工具服务器与测试：不经过子进程，消息直接投递到对端的处理器。
 *
 * @returns 客户端侧与服务端侧的传输
 */
export function createInProcessTransport(): {
  client: MessageTransport
  server: MessageTransport
} {
  let clientHandlers: TransportHandlers | null = null
  let serverHandlers: TransportHandlers | null = null
  let closed = false

  /** 异步投递，避免调用方在 send 过程中重入。 */
  const deliver = (target: () => TransportHandlers | null, message: JsonRpcMessage): void => {
    queueMicrotask(() => {
      if (closed) return
      target()?.onMessage(message)
    })
  }

  const client: MessageTransport = {
    kind: 'inprocess',
    send: (message) => deliver(() => serverHandlers, message),
    setHandlers: (handlers) => {
      clientHandlers = handlers
    },
    close: async () => {
      if (closed) return
      closed = true
      serverHandlers?.onClose?.('客户端关闭了传输')
    },
  }

  const server: MessageTransport = {
    kind: 'inprocess',
    send: (message) => deliver(() => clientHandlers, message),
    setHandlers: (handlers) => {
      serverHandlers = handlers
    },
    close: async () => {
      if (closed) return
      closed = true
      clientHandlers?.onClose?.('服务端关闭了传输')
    },
  }

  return { client, server }
}

/* ------------------------------------------------------------------ */
/* stdio 传输                                                          */
/* ------------------------------------------------------------------ */

export interface StdioTransportOptions {
  command: string
  args?: readonly string[]
  env?: Record<string, string>
  cwd?: string
}

/** 基于子进程 stdio 的传输：MCP 官方规定的换行分隔 JSON-RPC。 */
export class StdioTransport implements MessageTransport {
  readonly kind = 'stdio'
  private readonly child: ChildProcessWithoutNullStreams
  private handlers: TransportHandlers | null = null
  private buffer = ''
  private closed = false

  constructor(options: StdioTransportOptions) {
    this.child = spawn(options.command, [...(options.args ?? [])], {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.consume(chunk))

    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => {
      const text = String(chunk).trim()
      if (text.length > 0) log.debug(`[mcp:${options.command}] ${text}`)
    })

    this.child.on('error', (error: Error) => {
      this.handlers?.onClose?.(`子进程启动失败：${error.message}`)
    })
    this.child.on('exit', (code) => {
      this.handlers?.onClose?.(`子进程退出（code=${String(code)}）`)
    })
  }

  send(message: JsonRpcMessage): void {
    if (this.closed) throw new Error('stdio 传输已关闭')
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  setHandlers(handlers: TransportHandlers): void {
    this.handlers = handlers
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.child.stdin.end()
    this.child.kill()
  }

  /** 按行切分并解析 JSON-RPC 消息。 */
  private consume(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const index = this.buffer.indexOf('\n')
      if (index < 0) break
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line.length === 0) continue
      try {
        this.handlers?.onMessage(JSON.parse(line) as JsonRpcMessage)
      } catch (error) {
        log.warn(`MCP 消息不是合法 JSON：${line.slice(0, 120)}`)
      }
    }
  }
}
