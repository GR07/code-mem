/**
 * 内置 MCP 工具服务器（演示"外部工具与数据源"的接入方式）。
 *
 * 它实现了 MCP 的 initialize / tools.list / tools.call / resources.list / resources.read，
 * 提供三个工具和一组数据源：
 *   - now()            当前时间
 *   - calculator(expr) 四则运算
 *   - read_document()  读取知识库目录里的文档
 *   - resources        文档列表，可通过合成的 read_resource 工具读取
 *
 * 想接真实的外部 MCP 服务器时，把 mcp.json 里的 transport 换成 stdio
 * （command + args）即可，客户端代码一行都不用改。
 */

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { JsonRpcMessage, JsonRpcRequest } from '../src/mcp/protocol.ts'
import { isRequest } from '../src/mcp/protocol.ts'
import type { MessageTransport } from '../src/mcp/transport.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const DOCS_DIR = path.join(ROOT, 'data', 'docs')
const MAX_DOC_CHARS = 4000

const TOOLS = [
  {
    name: 'now',
    description: '获取当前的日期和时间（本地时区）。用户问"今天几号""现在几点"时使用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'calculator',
    description: '计算四则运算表达式，支持 + - * / % 与括号，例如 (3+4)*5。不要用它做与数学无关的事。',
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: '要计算的表达式，例如 (12+8)/4' },
      },
      required: ['expression'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_document',
    description: '读取知识库目录里的文档全文（文件名为示例：4.位置编码.md）。需要通读整篇而不是片段时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '文档文件名，必须位于 data/docs 目录内' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
]

/**
 * 启动服务器（把处理器挂到传输上）。
 *
 * @param transport 服务端侧的传输
 */
export function createServer(transport: MessageTransport): void {
  transport.setHandlers({
    onMessage: (message: JsonRpcMessage) => {
      if (!isRequest(message)) return
      void dispatch(transport, message)
    },
  })
}

async function dispatch(transport: MessageTransport, message: JsonRpcRequest): Promise<void> {
  try {
    const result = await handle(message.method, message.params)
    transport.send({ jsonrpc: '2.0', id: message.id, result })
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    const code = error instanceof RpcError ? error.code : -32603
    transport.send({ jsonrpc: '2.0', id: message.id, error: { code, message: text } })
  }
}

class RpcError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(message)
    this.code = code
    this.name = 'RpcError'
  }
}

async function handle(method: string, params: unknown): Promise<unknown> {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'demo-tools', version: '0.1.0' },
      }

    case 'tools/list':
      return { tools: TOOLS }

    case 'tools/call': {
      const { name, arguments: rawArgs } = (params ?? {}) as { name?: string; arguments?: unknown }
      const args = (rawArgs ?? {}) as Record<string, unknown>
      return callTool(name ?? '', args)
    }

    case 'resources/list':
      return { resources: await listResources() }

    case 'resources/read': {
      const { uri } = (params ?? {}) as { uri?: string }
      const name = decodeURIComponent(String(uri ?? '').replace(/^file:\/\/docs\//, ''))
      const text = await readDoc(name)
      return { contents: [{ uri: String(uri), mimeType: 'text/markdown', text }] }
    }

    default:
      throw new RpcError(-32601, `未实现的方法：${method}`)
  }
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'now': {
      const now = new Date()
      return { content: [{ type: 'text', text: now.toLocaleString('zh-CN', { hour12: false }) }] }
    }

    case 'calculator': {
      const expression = String(args.expression ?? '').trim()
      if (expression.length === 0) throw new RpcError(-32602, '缺少参数 expression')
      const value = evaluate(expression)
      return { content: [{ type: 'text', text: `${expression} = ${value}` }] }
    }

    case 'read_document': {
      const documentName = String(args.name ?? '').trim()
      const text = await readDoc(documentName)
      return { content: [{ type: 'text', text }] }
    }

    default:
      throw new RpcError(-32602, `未知工具：${name}`)
  }
}

/** 列出 data/docs 下的文档作为数据源。 */
async function listResources(): Promise<Array<{ uri: string; name: string; mimeType: string }>> {
  const entries = await readdir(DOCS_DIR, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => ({
      uri: `file://docs/${encodeURIComponent(entry.name)}`,
      name: entry.name,
      mimeType: 'text/markdown',
    }))
}

/** 读取文档，限制在 data/docs 内并截断到可放进上下文的大小。 */
async function readDoc(name: string): Promise<string> {
  if (name.length === 0) throw new RpcError(-32602, '缺少文档名')
  const resolved = path.resolve(DOCS_DIR, name)
  if (!resolved.startsWith(DOCS_DIR + path.sep)) {
    throw new RpcError(-32602, '只能读取 data/docs 目录内的文档')
  }

  try {
    const text = await readFile(resolved, 'utf8')
    return text.length > MAX_DOC_CHARS
      ? `${text.slice(0, MAX_DOC_CHARS)}\n\n…（已截断，原文共 ${text.length} 字）`
      : text
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined
    if (code === 'ENOENT') throw new RpcError(-32602, `文档不存在：${name}`)
    throw error
  }
}

/* ------------------------------------------------------------------ */
/* 极小的表达式求值器（不引入 eval）                                    */
/* ------------------------------------------------------------------ */

/** 计算四则运算表达式。 */
export function evaluate(expression: string): number {
  let position = 0
  const source = expression.replace(/\s+/g, '')

  const peek = (): string => source[position] ?? ''

  const parseNumber = (): number => {
    const start = position
    while (/[0-9.]/.test(peek())) position++
    if (start === position) throw new RpcError(-32602, `表达式在位置 ${position} 处缺少数字`)
    const value = Number(source.slice(start, position))
    if (!Number.isFinite(value)) throw new RpcError(-32602, `无法解析数字：${source.slice(start, position)}`)
    return value
  }

  const parseFactor = (): number => {
    if (peek() === '-') {
      position++
      return -parseFactor()
    }
    if (peek() === '+') {
      position++
      return parseFactor()
    }
    if (peek() === '(') {
      position++
      const value = parseExpression()
      if (peek() !== ')') throw new RpcError(-32602, '括号不匹配')
      position++
      return value
    }
    return parseNumber()
  }

  const parseTerm = (): number => {
    let value = parseFactor()
    for (;;) {
      const operator = peek()
      if (operator !== '*' && operator !== '/' && operator !== '%') return value
      position++
      const right = parseFactor()
      if ((operator === '/' || operator === '%') && right === 0) {
        throw new RpcError(-32602, '除数不能为 0')
      }
      value = operator === '*' ? value * right : operator === '/' ? value / right : value % right
    }
  }

  const parseExpression = (): number => {
    let value = parseTerm()
    for (;;) {
      const operator = peek()
      if (operator !== '+' && operator !== '-') return value
      position++
      const right = parseTerm()
      value = operator === '+' ? value + right : value - right
    }
  }

  const result = parseExpression()
  if (position !== source.length) {
    throw new RpcError(-32602, `表达式在位置 ${position} 处无法解析：${source.slice(position)}`)
  }
  if (!Number.isFinite(result)) throw new RpcError(-32602, '计算结果不是有限数值')
  return Math.round(result * 1e10) / 1e10
}
