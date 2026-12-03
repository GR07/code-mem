/**
 * 领域类型：解析 → 切块 → 入库 → 检索 → 生成，各阶段的公共数据结构。
 *
 * 这里的类型是整个项目的主干。改这里等于改流水线，改完要同步改 README 里的
 * 流程图与 `docs/` 说明。
 */

/** 片段在原文中的定位信息，决定"引用能不能点回原文"。 */
export interface Locator {
  /** PDF 页码，从 1 开始 */
  page?: number
  /** 章节路径，如 ['部署', '3.2 环境变量'] */
  headingPath?: string[]
  /** 纯文本文件的行号范围 */
  lineStart?: number
  lineEnd?: number
}

/** 解析器输出的最小单元：一段正文 + 它能追溯到的位置。 */
export interface ParsedBlock {
  text: string
  page?: number
  headingPath?: string[]
  lineStart?: number
  lineEnd?: number
}

/** 一篇文档的解析结果。 */
export interface ParsedDoc {
  docId: string
  docTitle: string
  /** 相对知识库根目录的路径，统一用 / 分隔 */
  sourcePath: string
  ext: string
  bytes: number
  /** 文件内容哈希，用于跳过未变更文档 */
  hash: string
  blocks: ParsedBlock[]
  warnings: string[]
}

/** 切块产物，是索引与检索的基本单位。 */
export interface Chunk {
  chunkId: string
  docId: string
  docTitle: string
  sourcePath: string
  /** 文档内序号，从 0 开始 */
  index: number
  /** 原文（会拼进提示词） */
  text: string
  /** 送往向量化的文本（带标题前缀，通常与 text 不同） */
  embedText: string
  /** text 的哈希，用于跨文档去重与增量复用 */
  contentHash: string
  locator: Locator
  /** 人类可读的位置，如「第 3 页 · §2.1 鉴权」 */
  locatorLabel: string
  charCount: number
}

/** 落盘后的片段，多了它在向量矩阵中的行号。 */
export interface StoredChunk extends Chunk {
  vectorRow: number
}

/** 索引清单里记录的文档元信息。 */
export interface IndexedDocMeta {
  docId: string
  /** 展示用文档名；标题重名时会被追加文件名区分 */
  docTitle: string
  /** 解析出来的原始标题，重名消歧每次都从它重新生成 docTitle（保证幂等） */
  baseTitle: string
  sourcePath: string
  ext: string
  bytes: number
  hash: string
  chunkCount: number
  warnings: string[]
  indexedAt: string
}

/** 索引清单，与 chunks.jsonl / vectors.f32 一起构成一个索引目录。 */
export interface IndexManifest {
  formatVersion: 1
  embeddingModel: string
  dim: number
  /** 切块算法版本，与 chunking 参数一起决定索引能否复用 */
  chunkerVersion: number
  chunking: { maxChars: number; overlapChars: number; minChars: number }
  createdAt: string
  docs: IndexedDocMeta[]
  totals: { docs: number; chunks: number }
}

/** 检索命中：片段 + 分数 + 各路召回明细。 */
export interface Hit {
  chunk: Chunk
  score: number
  scores: { dense?: number; bm25?: number; rerank?: number }
  /** 来源类型：知识库文档，或历史对话记忆（默认 document） */
  kind?: 'document' | 'memory'
}

/** 引用来源类型。 */
export type SourceKind = 'document' | 'memory'

/** 送给前端的召回段落（含是否被答案引用）。 */
export interface RetrievedDoc {
  chunkId: string
  docId: string
  docTitle: string
  sourcePath: string
  locatorLabel: string
  snippet: string
  score: number
  /** 分数的可读形式，如「向量 82% · 关键词 12.4」 */
  scoreLabel: string
  cited: boolean
  kind: SourceKind
}

/** 一条被答案真正引用的参考文献。 */
export interface Reference {
  /** 答案中的引用编号，从 1 开始，按首次出现顺序重排 */
  index: number
  chunkId: string
  docTitle: string
  sourcePath: string
  locatorLabel: string
  snippet: string
  score: number
  /** 分数的可读形式 */
  scoreLabel: string
  kind: SourceKind
}

/** 一次问答的完整结果。 */
export interface AnswerResult {
  question: string
  answer: string
  /** 被引用到的文献，编号与正文中的 [n] 一一对应 */
  references: Reference[]
  /** 全部召回段落，供前端展示"检索到了但没被引用"的部分 */
  retrieved: RetrievedDoc[]
  /** 多轮助手才有：本次用到的记忆摘要与召回情况 */
  memory?: import('./memory/types.ts').MemoryTrace
  /** 模型的思考过程（开启思考模式时才有） */
  reasoning?: string
  warnings: string[]
  stats: {
    retriever: string
    retrieved: number
    cited: number
    latencyMs: number
    promptTokens?: number
    completionTokens?: number
  }
}

/** 索引统计，供 `stats` 命令与前端健康检查使用。 */
export interface IndexStats {
  exists: boolean
  docs: number
  chunks: number
  dim: number
  embeddingModel: string
  createdAt?: string
  chunking?: IndexManifest['chunking']
}
