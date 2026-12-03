/**
 * Word 解析：先用 mammoth 转成 HTML，再复用 HTML 解析器。
 *
 * 好处是标题样式（Heading 1/2）会被转成 h1/h2，章节路径与网页文档完全一致；
 * 代价是 .docx 没有"页"的概念，引用只能定位到章节而不是页码。
 */

import mammoth from 'mammoth'
import type { ParsedBlock } from '../types.ts'
import { parseHtml } from './html.ts'

export interface ParsedDocx {
  blocks: ParsedBlock[]
  title?: string
  warnings: string[]
}

/**
 * 解析 .docx 文件。
 *
 * @param absPath 文件绝对路径（mammoth 需要自己读文件）
 * @returns 块列表、标题与解析告警
 */
export async function parseDocx(absPath: string): Promise<ParsedDocx> {
  const result = await mammoth.convertToHtml({ path: absPath })
  const { blocks, title } = parseHtml(result.value)
  const warnings = result.messages.map((message) => `${message.type}: ${message.message}`)
  return { blocks, title, warnings }
}
