/**
 * 解析入口：按扩展名分发，统一产出 `ParsedDoc`。
 *
 * 新增格式只需在这里加一个分支，并把扩展名加进 `SUPPORTED_EXTENSIONS`，
 * 入库、切块、检索三层的代码完全不用改。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { ParsedBlock, ParsedDoc } from '../types.ts'
import { docIdFromPath, sha1 } from '../util/hash.ts'
import { parseDocx } from './docx.ts'
import { parseHtml } from './html.ts'
import { parseMarkdown } from './markdown.ts'
import { parsePdf } from './pdf.ts'
import { parsePlainText } from './text.ts'

/** 目前支持的扩展名。 */
export const SUPPORTED_EXTENSIONS = ['.md', '.markdown', '.txt', '.html', '.htm', '.pdf', '.docx'] as const

/** 判断某个文件是否受支持。 */
export function isSupported(ext: string): boolean {
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(ext.toLowerCase())
}

/**
 * 解析一篇文档。
 *
 * @param absPath 文件绝对路径
 * @param relativePath 相对知识库根目录的路径（用于 docId 与引用展示）
 * @returns 统一的解析结果
 * @throws 文件类型不支持，或解析器内部报错
 */
export async function parseDocument(absPath: string, relativePath: string): Promise<ParsedDoc> {
  const ext = path.extname(absPath).toLowerCase()
  const baseTitle = path.basename(absPath, path.extname(absPath))

  if (!isSupported(ext)) {
    throw new Error(
      `不支持的文件类型 ${ext}（${path.basename(absPath)}）。支持：${SUPPORTED_EXTENSIONS.join(' / ')}`,
    )
  }

  const bytes = await readFile(absPath)
  const hash = sha1(bytes, 40)

  let blocks: ParsedBlock[] = []
  let title: string | undefined
  const warnings: string[] = []

  switch (ext) {
    case '.md':
    case '.markdown': {
      const parsed = parseMarkdown(bytes.toString('utf8'))
      blocks = parsed.blocks
      title = parsed.title
      break
    }
    case '.txt': {
      blocks = parsePlainText(bytes.toString('utf8'))
      break
    }
    case '.html':
    case '.htm': {
      const parsed = parseHtml(bytes.toString('utf8'))
      blocks = parsed.blocks
      title = parsed.title
      break
    }
    case '.pdf': {
      const parsed = await parsePdf(bytes)
      blocks = parsed.blocks
      title = parsed.title
      warnings.push(...parsed.warnings)
      break
    }
    case '.docx': {
      const parsed = await parseDocx(absPath)
      blocks = parsed.blocks
      title = parsed.title
      warnings.push(...parsed.warnings)
      break
    }
    default:
      // isSupported 已经拦过，这里只为类型收窄
      throw new Error(`不支持的文件类型 ${ext}`)
  }

  if (blocks.length === 0) warnings.push('没有解析出任何文本')

  // 有些文档的一级标题只是个小节名（例如「问题」），拿它当文档名会让引用卡片看不懂，
  // 这种情况回退到文件名。
  const headingTitle = title?.trim()
  const usableTitle = headingTitle !== undefined && headingTitle.length >= 4

  return {
    docId: docIdFromPath(relativePath),
    docTitle: usableTitle ? headingTitle : baseTitle,
    sourcePath: relativePath,
    ext,
    bytes: bytes.length,
    hash,
    blocks,
    warnings: [...new Set(warnings)],
  }
}
