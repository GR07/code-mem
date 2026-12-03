/**
 * 入库流水线：增量构建索引。
 *
 * 三层复用，避免重复付费：
 * 1. 文档级：文件内容哈希没变 → 直接复用这篇文档的全部片段；
 * 2. 片段级：片段文本哈希在旧索引里出现过（改了个标题、挪了个位置、两篇文档
 *    内容重复）→ 复用旧向量；
 * 3. 请求级：剩下的片段去重后一次性批量向量化。
 *
 * 只用「文件内容哈希」判断变更，比 mtime 可靠：重新保存一次不改变内容的文件
 * 不会触发重新向量化。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { ChunkingOptions } from '../config.ts'
import type { Embedder } from '../llm/embedder.ts'
import type { Chunk, IndexManifest, IndexedDocMeta, ParsedDoc, StoredChunk } from '../types.ts'
import { SUPPORTED_EXTENSIONS, parseDocument } from '../parse/index.ts'
import { VectorIndex } from '../store/vector-index.ts'
import { exists, walkFiles } from '../util/fs.ts'
import { docIdFromPath, sha1 } from '../util/hash.ts'
import { log } from '../util/log.ts'
import { CHUNKER_VERSION, chunkDocument } from './chunker.ts'

export interface IngestOptions {
  docsDir: string
  indexDir: string
  chunking: ChunkingOptions
  embedder: Embedder
  /** 忽略文件哈希，全部重新解析切块（向量仍按内容哈希复用） */
  force?: boolean
  onEvent?: (event: IngestEvent) => void
}

export type IngestEvent =
  | { type: 'scan'; files: number }
  | { type: 'doc'; sourcePath: string; status: 'added' | 'updated' | 'unchanged' | 'failed'; chunks: number }
  | { type: 'embedding'; texts: number }

export interface IngestReport {
  docsTotal: number
  added: string[]
  updated: string[]
  unchanged: string[]
  removed: string[]
  failed: Array<{ sourcePath: string; error: string }>
  chunks: number
  chunksReused: number
  chunksEmbedded: number
  uniqueTextsEmbedded: number
  embeddingTokens: number
  embeddingRequests: number
  durationMs: number
  warnings: string[]
}

interface DocEntry {
  meta: IndexedDocMeta
  chunks: Chunk[]
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/')
}

/**
 * 文档标题重名时追加文件名，避免引用卡片上出现两篇同名文档。
 *
 * 每次都从 baseTitle 重新生成，保证反复入库不会叠加后缀（幂等）。
 *
 * @param entries 本次要写入索引的文档
 */
function disambiguateTitles(entries: DocEntry[]): void {
  const groups = new Map<string, DocEntry[]>()
  for (const entry of entries) {
    const base = entry.meta.baseTitle ?? entry.meta.docTitle
    const list = groups.get(base)
    if (list) list.push(entry)
    else groups.set(base, [entry])
  }

  for (const [base, list] of groups) {
    if (list.length < 2) {
      for (const entry of list) {
        entry.meta.docTitle = base
        for (const chunk of entry.chunks) chunk.docTitle = base
      }
      continue
    }

    for (const entry of list) {
      const stem = path.basename(entry.meta.sourcePath).replace(/\.(md|markdown|pdf|docx|txt|html?)$/i, '')
      const title = `${base}（${stem}）`
      entry.meta.docTitle = title
      for (const chunk of entry.chunks) chunk.docTitle = title
    }
  }
}

/** 从旧索引里取出可直接复用的文档与向量。 */function collectReusable(
  previous: VectorIndex | null,
): { byDoc: Map<string, DocEntry>; vectorByHash: Map<string, Float32Array> } {
  const byDoc = new Map<string, DocEntry>()
  const vectorByHash = new Map<string, Float32Array>()
  if (!previous) return { byDoc, vectorByHash }

  for (const meta of previous.manifest.docs) byDoc.set(meta.docId, { meta, chunks: [] })

  for (const stored of previous.chunks) {
    const entry = byDoc.get(stored.docId)
    if (entry) entry.chunks.push(stored)
    const start = stored.vectorRow * previous.dim
    vectorByHash.set(stored.contentHash, previous.vectors.subarray(start, start + previous.dim))
  }

  for (const entry of byDoc.values()) entry.chunks.sort((a, b) => a.index - b.index)
  return { byDoc, vectorByHash }
}

/** 判断旧索引是否与当前模型/切块参数兼容；不兼容就必须重建。 */
function isCompatible(previous: VectorIndex, embedder: Embedder, chunking: ChunkingOptions): boolean {
  return (
    previous.manifest.chunkerVersion === CHUNKER_VERSION &&
    previous.manifest.embeddingModel === embedder.model &&
    previous.dim === embedder.dim &&
    previous.manifest.chunking.maxChars === chunking.maxChars &&
    previous.manifest.chunking.overlapChars === chunking.overlapChars &&
    previous.manifest.chunking.minChars === chunking.minChars
  )
}

/**
 * 执行一次增量入库。
 *
 * @param options 知识库目录、索引目录、切块参数与向量化器
 * @returns 本次入库的统计报告
 * @throws 知识库目录不存在，或最终向量缺失（数据一致性问题）时
 */
export async function ingest(options: IngestOptions): Promise<IngestReport> {
  const started = Date.now()
  const { docsDir, indexDir, chunking, embedder, force = false } = options

  if (!(await exists(docsDir))) {
    throw new Error(`知识库目录不存在：${docsDir}\n请把 PDF / Word / Markdown 文档放进去，或用 RAG_DOCS_DIR 指定目录。`)
  }

  const files = await walkFiles(docsDir, { exts: SUPPORTED_EXTENSIONS })
  options.onEvent?.({ type: 'scan', files: files.length })

  const report: IngestReport = {
    docsTotal: files.length,
    added: [],
    updated: [],
    unchanged: [],
    removed: [],
    failed: [],
    chunks: 0,
    chunksReused: 0,
    chunksEmbedded: 0,
    uniqueTextsEmbedded: 0,
    embeddingTokens: 0,
    embeddingRequests: 0,
    durationMs: 0,
    warnings: [],
  }

  if (files.length === 0) {
    report.warnings.push(`目录里没有可解析的文件（支持 ${SUPPORTED_EXTENSIONS.join(' / ')}）`)
  }

  let previous: VectorIndex | null = null
  try {
    previous = await VectorIndex.load(indexDir)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.warn(`旧索引无法加载，将全量重建：${message}`)
    report.warnings.push(`旧索引损坏，已全量重建：${message}`)
  }

  if (previous && !force && !isCompatible(previous, embedder, chunking)) {
    const reason =
      previous.manifest.chunkerVersion !== CHUNKER_VERSION
        ? `切块算法版本变了（旧 v${String(previous.manifest.chunkerVersion)}，新 v${CHUNKER_VERSION}）`
        : previous.manifest.embeddingModel !== embedder.model || previous.dim !== embedder.dim
          ? `向量模型/维度变了（旧：${previous.manifest.embeddingModel}/${previous.dim} 维，新：${embedder.model}/${embedder.dim} 维）`
          : '切块参数变了'
    log.warn(`${reason}，将全量重建索引`)
    report.warnings.push(`${reason}，已全量重建`)
    previous = null
  }

  // --force 只强制"重新解析 + 重新切块"，向量仍按内容哈希复用：
  // 改切块逻辑或文档名规则时，片段内容往往没变，没必要重新向量化（那是真金白银）。
  const reusableAll = collectReusable(previous)
  const reusable = force
    ? { byDoc: new Map<string, DocEntry>(), vectorByHash: reusableAll.vectorByHash }
    : reusableAll

  const entries: DocEntry[] = []
  const seenDocIds = new Set<string>()
  /** 待向量化的去重文本：contentHash → embedText */
  const pendingTexts = new Map<string, string>()
  /** 本次真正调用向量模型得到的片段哈希，用于统计"新向量化"与"复用" */
  const embeddedHashes = new Set<string>()

  for (const absPath of files) {
    const relativePath = toPosix(path.relative(docsDir, absPath))
    const docId = docIdFromPath(relativePath)
    seenDocIds.add(docId)

    let bytes: Buffer
    try {
      bytes = await readFile(absPath)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      report.failed.push({ sourcePath: relativePath, error: message })
      options.onEvent?.({ type: 'doc', sourcePath: relativePath, status: 'failed', chunks: 0 })
      continue
    }
    const hash = sha1(bytes, 40)

    const cached = reusable.byDoc.get(docId)
    if (cached && cached.meta.hash === hash) {
      // 老索引里可能没有 baseTitle（字段是后加的），补一份再复用
      cached.meta.baseTitle = cached.meta.baseTitle ?? cached.meta.docTitle
      entries.push(cached)
      report.unchanged.push(relativePath)
      report.chunks += cached.chunks.length
      options.onEvent?.({ type: 'doc', sourcePath: relativePath, status: 'unchanged', chunks: cached.chunks.length })
      continue
    }

    let parsed: ParsedDoc
    try {
      parsed = await parseDocument(absPath, relativePath)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      report.failed.push({ sourcePath: relativePath, error: message })
      report.warnings.push(`${relativePath} 解析失败：${message}`)
      options.onEvent?.({ type: 'doc', sourcePath: relativePath, status: 'failed', chunks: 0 })
      continue
    }

    const chunks = chunkDocument(parsed, chunking)
    for (const warning of parsed.warnings) report.warnings.push(`${relativePath}：${warning}`)
    for (const chunk of chunks) {
      if (!reusable.vectorByHash.has(chunk.contentHash) && !pendingTexts.has(chunk.contentHash)) {
        pendingTexts.set(chunk.contentHash, chunk.embedText)
      }
    }

    entries.push({
      meta: {
        docId,
        docTitle: parsed.docTitle,
        baseTitle: parsed.docTitle,
        sourcePath: relativePath,
        ext: parsed.ext,
        bytes: parsed.bytes,
        hash: parsed.hash,
        chunkCount: chunks.length,
        warnings: parsed.warnings,
        indexedAt: new Date().toISOString(),
      },
      chunks,
    })

    report.chunks += chunks.length
    if (cached) report.updated.push(relativePath)
    else report.added.push(relativePath)
    options.onEvent?.({
      type: 'doc',
      sourcePath: relativePath,
      status: cached ? 'updated' : 'added',
      chunks: chunks.length,
    })
  }

  // 已删除的文档：旧索引里有、这次没扫到
  if (previous) {
    for (const meta of previous.manifest.docs) {
      if (!seenDocIds.has(meta.docId)) report.removed.push(meta.sourcePath)
    }
  }

  if (pendingTexts.size > 0) {
    options.onEvent?.({ type: 'embedding', texts: pendingTexts.size })
    const items = [...pendingTexts.entries()]
    const result = await embedder.embed(items.map(([, text]) => text))
    items.forEach(([contentHash], index) => {
      const vector = result.vectors[index]
      if (!vector) throw new Error(`第 ${index} 条文本没有返回向量，入库中止。`)
      reusable.vectorByHash.set(contentHash, vector)
      embeddedHashes.add(contentHash)
    })
    report.uniqueTextsEmbedded = items.length
    report.embeddingTokens = result.tokens
    report.embeddingRequests = result.requests
  }

  // 按路径排序，保证同一批文档得到稳定的索引顺序
  entries.sort((a, b) => a.meta.sourcePath.localeCompare(b.meta.sourcePath))
  disambiguateTitles(entries)

  const finalChunks: StoredChunk[] = []
  const totalChunks = entries.reduce((sum, entry) => sum + entry.chunks.length, 0)
  const vectors = new Float32Array(totalChunks * embedder.dim)

  for (const entry of entries) {
    for (const chunk of entry.chunks) {
      const vector = reusable.vectorByHash.get(chunk.contentHash)
      if (!vector) throw new Error(`片段 ${chunk.chunkId} 缺少向量，入库中止（数据不一致）。`)
      const row = finalChunks.length
      vectors.set(vector, row * embedder.dim)
      finalChunks.push({ ...chunk, vectorRow: row })
    }
  }

  report.chunksEmbedded = entries.reduce(
    (sum, entry) => sum + entry.chunks.filter((chunk) => embeddedHashes.has(chunk.contentHash)).length,
    0,
  )
  report.chunksReused = totalChunks - report.chunksEmbedded

  const manifest: IndexManifest = {
    formatVersion: 1,
    embeddingModel: embedder.model,
    dim: embedder.dim,
    chunkerVersion: CHUNKER_VERSION,
    chunking,
    createdAt: new Date().toISOString(),
    docs: entries.map((entry) => entry.meta),
    totals: { docs: entries.length, chunks: finalChunks.length },
  }

  await VectorIndex.save(indexDir, { manifest, chunks: finalChunks, vectors })

  report.durationMs = Date.now() - started
  return report
}
