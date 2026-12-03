/**
 * 百炼云端知识库检索器（对照用）。
 *
 * 你已经把文档上传到百炼控制台建好了知识库，这里直接调它的检索接口，
 * 用来和"本地自建全链路"做效果对照：同样的文档、同样的问题，看哪种召回更准。
 *
 * ⚠️ 关于接口的确定性：
 * 百炼知识库的检索有三条路径（OpenAPI Retrieve / RAG API / 知识检索服务），
 * 其中只有 RAG API 用 API Key 鉴权、不需要 AccessKey 签名，本实现走这条。
 * 但官方文档没有完整公布该接口的返回结构细节，不同空间/版本可能返回
 * `data.nodes`、`nodes` 或 `Data.Nodes`，`Metadata` 可能是对象也可能是 JSON 字符串。
 * 因此这里的解析是"宽进"的：先按已知路径找，再广度优先找形似片段的数组。
 * 解析失败时日志会打出响应字段名，方便按实际返回微调。
 */

import type { BailianOptions } from '../config.ts'
import type { Chunk, Hit, Locator } from '../types.ts'
import { describeLocator } from '../ingest/chunker.ts'
import { sha1 } from '../util/hash.ts'
import { log } from '../util/log.ts'
import { truncate } from '../util/text.ts'
import type { Retriever, RetrieveOptions } from './types.ts'

/** RAG API 检索路径（WorkspaceId + 地域拼出完整地址）。 */
const RETRIEVE_PATH = '/api/v1/indices/rag/index/retrieve'

/** 已知的片段数组位置，按可能性排序。 */
const NODE_PATHS: ReadonlyArray<readonly string[]> = [
  ['data', 'nodes'],
  ['data', 'Nodes'],
  ['nodes'],
  ['Nodes'],
  ['output', 'nodes'],
  ['result', 'nodes'],
  ['data', 'data', 'nodes'],
  ['data', 'result', 'nodes'],
  ['data', 'items'],
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 判断一个对象是否像检索片段。 */
function isNodeLike(value: unknown): boolean {
  if (!isRecord(value)) return false
  return ['text', 'Text', 'content', 'Content', 'metadata', 'Metadata', 'score', 'Score'].some(
    (key) => key in value,
  )
}

/** 在响应中定位片段数组；找不到返回 null，找到空数组表示"检索成功但无结果"。 */
function pickNodes(payload: unknown): unknown[] | null {
  let emptyCandidate: unknown[] | null = null

  for (const candidatePath of NODE_PATHS) {
    let current: unknown = payload
    for (const key of candidatePath) {
      if (!isRecord(current)) {
        current = undefined
        break
      }
      current = current[key]
    }
    if (!Array.isArray(current)) continue
    if (current.some(isNodeLike)) return current
    if (emptyCandidate === null) emptyCandidate = current
  }

  // 兜底：广度优先找第一个"元素像片段"的数组
  const queue: Array<{ value: unknown; depth: number }> = [{ value: payload, depth: 0 }]
  while (queue.length > 0) {
    const item = queue.shift()
    if (!item || item.depth > 5) continue
    if (Array.isArray(item.value)) {
      if (item.value.some(isNodeLike)) return item.value
      continue
    }
    if (isRecord(item.value)) {
      for (const child of Object.values(item.value)) {
        queue.push({ value: child, depth: item.depth + 1 })
      }
    }
  }

  return emptyCandidate
}

/** Metadata 可能是对象，也可能是 JSON 字符串（官方两份示例不一致）。 */
function normalizeMetadata(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      return isRecord(parsed) ? parsed : {}
    } catch (error) {
      // 只有 JSON 语法错误才降级为空对象，其它异常继续抛出
      if (error instanceof SyntaxError) return {}
      throw error
    }
  }
  return isRecord(raw) ? raw : {}
}

function pickString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function pickNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

/** 页码可能是数组；云端是 0 基（首个切片返回 [0]），这里统一成 1 基。 */
function toPage(value: unknown): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  const parsed = pickNumber(raw)
  if (parsed === undefined) return undefined
  return Math.max(1, Math.round(parsed) + 1)
}

/** 把 HTTP 失败翻译成"下一步该改什么"，而不是只抛一个状态码。 */
function describeHttpFailure(status: number, body: string, options: BailianOptions): string {
  const head = `百炼知识库检索失败（HTTP ${status}）：${truncate(body, 300)}`
  switch (status) {
    case 401:
      return `${head}\nAPI Key 无效或未提供：确认 DASHSCOPE_API_KEY 是「${options.region}」地域可用的 Key（Key 按地域绑定）。`
    case 403:
      return `${head}\n这个 Key 没有访问该知识库的权限：确认 Key 所属账号在业务空间 ${options.workspaceId} 内，且知识库属于该空间。`
    case 404:
      return `${head}\n资源不存在：确认 BAILIAN_INDEX_ID 是「知识库 ID」而不是应用 ID，或改用 BAILIAN_ENDPOINT 指定实际地址。`
    case 429:
      return `${head}\n触发限流：标准版知识库大约 1 QPS（每 10 秒 10 次），降低并发或稍后重试。`
    default:
      return `${head}\n请检查 BAILIAN_WORKSPACE_ID / BAILIAN_INDEX_ID / BAILIAN_REGION，或设置 BAILIAN_ENDPOINT 直接指定检索地址。`
  }
}

export interface BailianRetrieverOptions {
  bailian: BailianOptions
  apiKey: string
  /** 自定义 fetch，便于测试注入 */
  fetchImpl?: typeof fetch
}

/** 百炼云端知识库检索器。 */
export class BailianRetriever implements Retriever {
  readonly name = 'bailian-kb'
  private readonly options: BailianOptions
  private readonly apiKey: string
  private readonly fetchImpl: typeof fetch

  constructor(options: BailianRetrieverOptions) {
    this.options = options.bailian
    this.apiKey = options.apiKey
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async search(question: string, options: RetrieveOptions = {}): Promise<Hit[]> {
    const trimmed = question.trim()
    if (trimmed.length === 0) return []

    const url =
      this.options.endpoint ??
      `https://${this.options.workspaceId}.${this.options.region}.maas.aliyuncs.com${RETRIEVE_PATH}`

    const body = {
      index_id: this.options.indexId,
      query: trimmed,
      ...this.options.extraBody,
    }

    const signal = options.signal ?? AbortSignal.timeout(30_000)
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    })

    const raw = await response.text()
    if (!response.ok) {
      throw new Error(describeHttpFailure(response.status, raw, this.options))
    }

    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw new Error(`百炼检索返回的不是 JSON：${truncate(raw, 300)}`)
    }

    const nodes = pickNodes(payload)
    if (!nodes) {
      const keys = isRecord(payload) ? Object.keys(payload).join(', ') : typeof payload
      log.warn(`百炼检索响应里没有找到片段数组（顶层字段：${keys}），本次按空结果处理`)
      return []
    }
    if (nodes.length === 0) {
      const total = isRecord(payload) && isRecord(payload.data) ? payload.data.total : undefined
      log.warn(
        `百炼知识库返回 0 条片段${total === undefined ? '' : `（total=${String(total)}）`}：` +
          '确认该知识库已上传文档，且索引构建已完成（控制台 → 知识库 → 文档列表 / 索引状态）。',
      )
      return []
    }

    const hits: Hit[] = []
    for (const node of nodes) {
      if (!isRecord(node)) continue
      const metadata = normalizeMetadata(node.Metadata ?? node.metadata)
      const text = pickString(node.Text, node.text, node.Content, node.content, metadata.content, metadata.text)
      if (!text) continue

      const docName = pickString(metadata.doc_name, metadata.docName, metadata.name, metadata.title) ?? '百炼云端文档'
      // 云端没有 hier_title，层级信息在 title 里：它把该 chunk 覆盖的所有标题用 | 连成一串。
      // 只取首尾两个，既说明"从哪开始"，也提示"跨了多个小节"。
      const heading = pickString(metadata.hier_title, metadata.hierTitle, metadata.title)
      const locator: Locator = {}

      // 只有 PDF 这类分页文档才谈得上页码。Markdown/TXT 的 page_number 恒为 [0]，
      // 直接当成"第 1 页"会误导用户，所以按原始文件扩展名判断要不要带页码。
      const docUrl = pickString(metadata.doc_url, metadata.docUrl, metadata.file_path)
      const isPaged = docUrl === undefined || /\.pdf(\?|$)/i.test(docUrl)
      const page = isPaged ? toPage(metadata.page_number ?? metadata.pageNumber) : undefined
      if (page !== undefined) locator.page = page
      if (heading) {
        const parts = heading
          .split(/[|>]/)
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
        if (parts.length > 2) {
          const first = parts[0] ?? ''
          const last = parts[parts.length - 1] ?? ''
          locator.headingPath = [`${first} … ${last}`]
        } else {
          locator.headingPath = parts
        }
      }

      const chunkId = `bailian-${sha1(`${docName}|${text}`, 10)}`
      const chunk: Chunk = {
        chunkId,
        docId: sha1(docName, 10),
        docTitle: docName,
        sourcePath: docName,
        index: hits.length,
        text,
        embedText: text,
        contentHash: sha1(text, 16),
        locator,
        locatorLabel: describeLocator(locator),
        charCount: text.length,
      }
      const score = pickNumber(node.Score, node.score, metadata._score) ?? 0
      // 云端返回的是 0–1 的相关度分数，映射成 dense 让分数标签显示成"相似度 xx%"
      hits.push({ chunk, score, scores: { dense: score } })
    }

    const topK = options.topK ?? this.options.topK
    return hits.slice(0, Math.max(1, topK))
  }
}
