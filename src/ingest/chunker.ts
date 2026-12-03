/**
 * 切块：把解析出的块按"章节 + 页码"分组，再在组内按句子滑动窗口切分。
 *
 * 为什么不是简单的按字符硬切：
 * - 硬切会把一句话、一个表格、一段代码拦腰截断，检索到的片段读不懂；
 * - 按章节分组后，一个块不会横跨两个章节，引用里的「§3.2 环境变量」才准确；
 * - 章节内按句子装填，尽量让块以完整句子开头和结尾。
 *
 * 重叠（overlap）是为了让"答案刚好落在切口两侧"的情况仍能被召回，
 * 代价是索引体积略增、同一句话可能被引用两次。
 */

import type { ChunkingOptions } from '../config.ts'
import type { Chunk, Locator, ParsedBlock, ParsedDoc } from '../types.ts'
import { sha1 } from '../util/hash.ts'
import { splitSentences, truncate } from '../util/text.ts'

/** 句子原子：token 级切块的最小单位，block 用于在拼接时恢复换行。 */
interface Atom {
  text: string
  block: number
}

/**
 * 切块算法版本。
 *
 * 改了切块逻辑（而不只是参数）就把它加一：索引里的片段是按旧算法切的，
 * 参数对比看不出来，只有版本号能把这件事暴露出来并触发重建。
 */
export const CHUNKER_VERSION = 2

/** 同一章节（且同一页）的连续块。 */
interface Group {
  key: string
  blocks: ParsedBlock[]
  headingPath?: string[]
  page?: number
  lineStart?: number
  lineEnd?: number
}

/** 把定位信息渲染成人看的字符串。 */
export function describeLocator(locator: Locator): string {
  const parts: string[] = []
  if (locator.page !== undefined) parts.push(`第 ${locator.page} 页`)
  if (locator.headingPath && locator.headingPath.length > 0) {
    parts.push(`§ ${truncate(locator.headingPath.join(' › '), 60)}`)
  }
  if (locator.lineStart !== undefined) {
    parts.push(
      locator.lineEnd !== undefined && locator.lineEnd !== locator.lineStart
        ? `第 ${locator.lineStart}–${locator.lineEnd} 行`
        : `第 ${locator.lineStart} 行`,
    )
  }
  return parts.length > 0 ? parts.join(' · ') : '全文'
}

/** 按「章节路径 + 页码」把连续块分组。 */
function groupBlocks(blocks: readonly ParsedBlock[]): Group[] {
  const groups: Group[] = []

  for (const block of blocks) {
    const key = `${(block.headingPath ?? []).join('>')}\u0000${block.page ?? ''}`
    const last = groups[groups.length - 1]

    if (last && last.key === key) {
      last.blocks.push(block)
      if (block.lineStart !== undefined) {
        last.lineStart = last.lineStart === undefined ? block.lineStart : Math.min(last.lineStart, block.lineStart)
      }
      if (block.lineEnd !== undefined) {
        last.lineEnd = last.lineEnd === undefined ? block.lineEnd : Math.max(last.lineEnd, block.lineEnd)
      }
      continue
    }

    groups.push({
      key,
      blocks: [block],
      headingPath: block.headingPath,
      page: block.page,
      lineStart: block.lineStart,
      lineEnd: block.lineEnd,
    })
  }

  return groups
}

/** 把组内文本切成句子原子，超长句子先按字符硬切。
 *
 * 每个物理行分配一个独立的 unit 序号，这样 `joinAtoms` 会在行与行之间补换行：
 * 表格行、列表项、代码行如果被压成一行，读起来就完全变味了。
 */
function buildAtoms(group: Group, maxChars: number): Atom[] {
  const atoms: Atom[] = []
  let unit = 0

  for (const block of group.blocks) {
    for (const rawLine of block.text.split('\n')) {
      const line = rawLine.trimEnd()
      if (line.trim().length === 0) continue

      for (const sentence of splitSentences(line)) {
        if (sentence.length <= maxChars) {
          atoms.push({ text: sentence, block: unit })
          continue
        }
        for (let i = 0; i < sentence.length; i += maxChars) {
          atoms.push({ text: sentence.slice(i, i + maxChars), block: unit })
        }
      }
      unit++
    }
  }
  return atoms
}

/**
 * 判断一个组是不是"只有标题、没有正文"。
 *
 * 这类组单独成块只会变成噪声：标题通常与文档名重复，任何问题都能把它召回，
 * 白占一个 top-K 名额，还会让引用卡片出现「第 1 行」这种没有信息量的位置。
 */
function isHeadingOnly(group: Group): boolean {
  if (group.blocks.length !== 1) return false
  const block = group.blocks[0]
  if (!block) return false
  const path = group.headingPath
  if (!path || path.length === 0) return false
  return block.text.trim() === (path[path.length - 1] ?? '').trim()
}

/** 拼接一个窗口的文本：同一块内的句子直接相连，跨块换行。 */
function joinAtoms(atoms: readonly Atom[]): string {
  let out = ''
  let previousBlock = -1
  for (const atom of atoms) {
    if (previousBlock !== -1 && atom.block !== previousBlock) out += '\n'
    out += atom.text
    previousBlock = atom.block
  }
  return out.trim()
}

/** 取出窗口尾部若干句作为下一窗口的开头，总长度接近但不超过 overlapChars。 */
function tailAtoms(atoms: readonly Atom[], overlapChars: number): Atom[] {
  if (overlapChars <= 0) return []
  const keep: Atom[] = []
  let size = 0
  for (let i = atoms.length - 1; i >= 0; i--) {
    const atom = atoms[i]
    if (!atom) break
    keep.unshift(atom)
    size += atom.text.length
    if (size >= overlapChars) break
  }
  return keep
}

/** 生成块的"用于向量化"的文本：标题前缀能显著提升主题相关性。 */
function buildEmbedText(docTitle: string, headingPath: string[] | undefined, text: string): string {
  const header = headingPath && headingPath.length > 0 ? `${docTitle} > ${headingPath.join(' > ')}` : docTitle
  return `${header}\n${text}`
}

/** 构造一个 Chunk。 */
function makeChunk(options: {
  doc: ParsedDoc
  index: number
  text: string
  group: Group
}): Chunk {
  const { doc, index, text, group } = options
  // 一级标题往往就是文档标题，放进"位置"里会和文档名重复，这里去掉
  const rawPath = group.headingPath ?? []
  const headingPath =
    rawPath.length > 0 && rawPath[0]?.trim() === doc.docTitle.trim() ? rawPath.slice(1) : rawPath

  const locator: Locator = {}
  if (group.page !== undefined) locator.page = group.page
  if (headingPath.length > 0) locator.headingPath = headingPath
  if (group.lineStart !== undefined) {
    locator.lineStart = group.lineStart
    if (group.lineEnd !== undefined) locator.lineEnd = group.lineEnd
  }

  return {
    chunkId: `${doc.docId}-${String(index + 1).padStart(3, '0')}`,
    docId: doc.docId,
    docTitle: doc.docTitle,
    sourcePath: doc.sourcePath,
    index,
    text,
    embedText: buildEmbedText(doc.docTitle, headingPath, text),
    contentHash: sha1(text, 16),
    locator,
    locatorLabel: describeLocator(locator),
    charCount: text.length,
  }
}

/**
 * 把一篇文档切成块。
 *
 * @param doc 解析结果
 * @param options 切块参数（最大长度、重叠、最小长度）
 * @returns 块列表，index 从 0 连续递增
 */
export function chunkDocument(doc: ParsedDoc, options: ChunkingOptions): Chunk[] {
  const maxChars = Math.max(100, options.maxChars)
  const overlapChars = Math.min(options.overlapChars, Math.floor(maxChars / 2))
  const chunks: Chunk[] = []
  let index = 0

  const groups = groupBlocks(doc.blocks)
  // 文档里同时有正文时，丢掉纯标题组；整篇只有标题时仍然保留，避免索引为空
  const hasBody = groups.some((group) => !isHeadingOnly(group))
  const effectiveGroups = hasBody ? groups.filter((group) => !isHeadingOnly(group)) : groups

  for (const group of effectiveGroups) {
    const atoms = buildAtoms(group, maxChars)
    if (atoms.length === 0) continue

    const firstChunkOfGroup = chunks.length
    let window: Atom[] = []
    let size = 0

    const flush = (): void => {
      const text = joinAtoms(window)
      window = []
      size = 0
      if (text.length === 0) return
      chunks.push(makeChunk({ doc, index, text, group }))
      index++
    }

    for (const atom of atoms) {
      if (size > 0 && size + atom.text.length > maxChars) {
        const carry = tailAtoms(window, overlapChars)
        const carrySize = carry.reduce((sum, item) => sum + item.text.length, 0)
        // 重叠部分过大时放弃重叠，否则窗口永远装不下新内容
        const usable = carrySize > maxChars / 2 ? [] : carry
        flush()
        window = usable
        size = usable.reduce((sum, item) => sum + item.text.length, 0)
      }
      window.push(atom)
      size += atom.text.length
    }

    const tailText = joinAtoms(window)
    if (tailText.length === 0) continue

    const hasPrevious = chunks.length > firstChunkOfGroup
    if (tailText.length < options.minChars && hasPrevious) {
      // 过短的尾块直接并进上一块，避免出现只有一行字的"碎片块"
      const previous = chunks[chunks.length - 1]
      if (previous) {
        previous.text = `${previous.text}\n${tailText}`
        previous.charCount = previous.text.length
        previous.contentHash = sha1(previous.text, 16)
        previous.embedText = buildEmbedText(previous.docTitle, previous.locator.headingPath, previous.text)
        if (group.lineEnd !== undefined) {
          previous.locator.lineEnd = group.lineEnd
          previous.locatorLabel = describeLocator(previous.locator)
        }
      }
      continue
    }

    flush()
  }

  return chunks
}
