/**
 * MCP（Model Context Protocol）协议类型。
 *
 * 这里只实现"客户端"需要的最小子集：initialize / tools.list / tools.call /
 * resources.list / resources.read。消息格式是 JSON-RPC 2.0。
 */

export type JsonRpcId = number | string

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: unknown
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

export interface JsonRpcErrorBody {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result?: unknown
  error?: JsonRpcErrorBody
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse

/** 判断是不是响应（有 id 且有 result/error）。 */
export function isResponse(message: JsonRpcMessage): message is JsonRpcResponse {
  return 'id' in message && !('method' in message)
}

/** 判断是不是请求（有 method 且有 id）。 */
export function isRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return 'method' in message && 'id' in message
}

/** 判断是不是通知（有 method 但没有 id）。 */
export function isNotification(message: JsonRpcMessage): message is JsonRpcNotification {
  return 'method' in message && !('id' in message)
}

/** MCP 工具定义。 */
export interface McpTool {
  name: string
  description?: string
  /** JSON Schema，直接作为 OpenAI function calling 的 parameters */
  inputSchema?: unknown
}

/** 工具调用结果（content 是若干内容块，最常见的是 text）。 */
export interface McpToolResult {
  content?: Array<{ type?: string; text?: string; [key: string]: unknown }>
  isError?: boolean
}

/** MCP 资源（数据源）。 */
export interface McpResource {
  uri: string
  name?: string
  description?: string
  mimeType?: string
}

/** 资源内容。 */
export interface McpResourceContents {
  contents?: Array<{ uri?: string; mimeType?: string; text?: string }>
}

export interface McpInitializeResult {
  protocolVersion: string
  capabilities?: Record<string, unknown>
  serverInfo?: { name?: string; version?: string }
}

/** 把工具结果转成纯文本，喂给模型。 */
export function toolResultToText(result: McpToolResult): string {
  const blocks = result.content ?? []
  const parts: string[] = []
  for (const block of blocks) {
    if (typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
    else parts.push(`[${block.type ?? 'unknown'} 内容块]`)
  }
  return parts.join('\n').trim()
}

/** 把资源内容转成纯文本。 */
export function resourceContentsToText(payload: McpResourceContents): string {
  const contents = payload.contents ?? []
  return contents
    .map((item) => (typeof item.text === 'string' ? item.text : `[${item.mimeType ?? 'binary'} 资源]`))
    .join('\n')
    .trim()
}
