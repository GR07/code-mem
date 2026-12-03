/**
 * deepseek-scout 的 Node 版（inprocess MCP 服务器）。
 *
 * 官方的 `deepseek-scout-mcp` 是 Python 包（FastMCP），但它的全部逻辑就是
 * 把 DeepSeek 的两个 REST 接口包成 MCP 工具：
 *   - POST https://api.deepseek.com/v1/tools/search
 *   - POST https://api.deepseek.com/v1/tools/fetch
 * 所以这里用 Node 内置 fetch 直接实现一份，省掉 uvx / Python 依赖，
 * 工具名、参数、返回结构与官方版保持一致（`deepseek-scout__deepseek_search` 等）。
 *
 * 与官方版的差异：
 * - 走 inprocess 传输，不启子进程，因此不会出现 `spawn uvx ENOENT`；
 * - 没有 resources 能力（官方版也没有），所以不会多出 read_resource 工具；
 * - 计费与限速仍由 DeepSeek 账号决定（Search / Fetch 各 5 QPS，5 元 / 1000 次成功请求）。
 *
 * 用法：mcp.json 里把 deepseek-scout 换成
 *   { "transport": "inprocess", "module": "mcp-servers/deepseek-scout-node.ts" }
 */

import type { JsonRpcMessage, JsonRpcRequest } from '../src/mcp/protocol.ts'
import { isRequest } from '../src/mcp/protocol.ts'
import type { MessageTransport } from '../src/mcp/transport.ts'

const BASE_URL = 'https://api.deepseek.com'
/** 搜索接口偶尔较慢，单次请求上限放到 45 秒（客户端整体超时由 mcp.json 的 timeoutMs 控制） */
const REQUEST_TIMEOUT_MS = 45_000

const SEARCH_DESCRIPTION =
  '使用 DeepSeek 搜索引擎搜索网页，返回结构化结果列表。' +
  '支持 site:、-site:、引号等搜索语法。' +
  'API Key 由服务端通过环境变量 DEEPSEEK_API_KEY 提供，无需也不能在工具参数中提供。'

const FETCH_DESCRIPTION =
  '抓取指定网页，并以 Markdown 文本返回正文内容。' +
  'API Key 由服务端通过环境变量 DEEPSEEK_API_KEY 提供，无需也不能在工具参数中提供。'

const TOOLS = [
  {
    name: 'deepseek_search',
    description: SEARCH_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            '搜索词，1～128 个字符，不能全为空白。支持 site:、-site:、"精确短语"、lang:、after:、before: 等搜索语法',
        },
        count: { type: 'integer', description: '返回结果条数，1～50，默认 10', minimum: 1, maximum: 50 },
        ori_question: { type: 'string', description: '触发本次搜索的用户原始问题，有助于理解搜索意图' },
        localization: { type: 'string', description: '用于优先返回本地化搜索结果的 IP 地址，默认为空字符串' },
        need_content: { type: 'boolean', description: '是否在结果中返回网页正文 content，默认 false' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'deepseek_fetch',
    description: FETCH_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要抓取的网页地址，必须为含 host 的 HTTP/HTTPS URL' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
]

/** JSON-RPC 错误，带 MCP 约定的错误码。 */
class RpcError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(message)
    this.code = code
    this.name = 'RpcError'
  }
}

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

async function handle(method: string, params: unknown): Promise<unknown> {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'deepseek-scout', version: '0.1.7-node' },
      }

    case 'tools/list':
      return { tools: TOOLS }

    case 'tools/call': {
      const { name, arguments: rawArgs } = (params ?? {}) as { name?: string; arguments?: unknown }
      const args = (rawArgs ?? {}) as Record<string, unknown>
      return callTool(name ?? '', args)
    }

    case 'resources/list':
      return { resources: [] }

    default:
      throw new RpcError(-32601, `未实现的方法：${method}`)
  }
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'deepseek_search':
      return { content: [{ type: 'text', text: await search(args) }] }

    case 'deepseek_fetch':
      return { content: [{ type: 'text', text: await fetchPage(args) }] }

    default:
      throw new RpcError(-32602, `未知工具：${name}`)
  }
}

/** 调 DeepSeek 搜索接口，返回格式化后的 JSON 文本。 */
async function search(args: Record<string, unknown>): Promise<string> {
  const query = String(args.query ?? '').trim()
  if (query.length === 0 || query.length > 128) throw new RpcError(-32602, 'query 长度必须在 1～128 个字符之间')

  const rawCount = args.count === undefined ? 10 : Number(args.count)
  const count = Number.isFinite(rawCount) ? Math.trunc(rawCount) : 10
  if (count < 1 || count > 50) throw new RpcError(-32602, 'count 必须在 1～50 之间')

  const payload: Record<string, unknown> = { query, count, need_content: args.need_content === true }
  const oriQuestion = typeof args.ori_question === 'string' ? args.ori_question.trim() : ''
  if (oriQuestion.length > 0) payload.ori_question = oriQuestion
  const localization = typeof args.localization === 'string' ? args.localization.trim() : ''
  if (localization.length > 0) payload.localization = localization

  return post('/v1/tools/search', payload)
}

/** 调 DeepSeek 抓取接口，返回页面标题 + Markdown 正文。 */
async function fetchPage(args: Record<string, unknown>): Promise<string> {
  const url = String(args.url ?? '').trim()
  if (!/^https?:\/\/[^\s/]+/i.test(url)) throw new RpcError(-32602, 'url 必须是含 host 的 HTTP/HTTPS 地址')
  return post('/v1/tools/fetch', { url })
}

/** 统一的 POST：带 Bearer Key、超时与错误转换。 */
async function post(pathname: string, payload: Record<string, unknown>): Promise<string> {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? ''
  if (apiKey.length === 0) {
    throw new RpcError(-32603, '缺少环境变量 DEEPSEEK_API_KEY：请在 .env 里填 DeepSeek 的 API Key（与百炼 Key 不是同一个）')
  }

  let response: Response
  try {
    response = await fetch(`${BASE_URL}${pathname}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RpcError(-32603, `请求 DeepSeek ${pathname} 失败：${message}`)
  }

  const body = await response.text()
  if (!response.ok) {
    // 接口错误是 OpenAI 兼容 JSON，原样带出去便于排查（401 Key、402 余额、429 限速等）
    throw new RpcError(
      response.status >= 500 ? -32603 : -32602,
      `DeepSeek ${pathname} 返回 HTTP ${response.status}：${body.slice(0, 800)}`,
    )
  }

  try {
    return JSON.stringify(JSON.parse(body), null, 2)
  } catch {
    return body
  }
}
