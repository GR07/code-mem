/**
 * PDF 解析：按页抽取文本，页码直接写进块，供引用定位。
 *
 * 用 unpdf（内部是 pdf.js）而不是调用云端 OCR：本地解析没有网络依赖、没有额外
 * 计费，代价是「扫描版 PDF（纯图片）」抽不出文字——这种情况会给出明确告警，
 * 需要 OCR 时再接百炼的文档智能。
 */

import { extractText, getDocumentProxy, getMeta } from 'unpdf'
import type { ParsedBlock } from '../types.ts'
import { paragraphize } from './common.ts'

export interface ParsedPdf {
  blocks: ParsedBlock[]
  pageCount: number
  title?: string
  warnings: string[]
}

/**
 * 解析 PDF 缓冲区。
 *
 * @param data PDF 文件字节
 * @returns 带页码的块列表、页数、文档标题与告警
 */
export async function parsePdf(data: Uint8Array): Promise<ParsedPdf> {
  // pdf.js 明确拒绝 Node 的 Buffer（虽然它是 Uint8Array 的子类），必须转成普通 Uint8Array
  const bytes = data.constructor === Uint8Array ? data : new Uint8Array(data)
  const pdf = await getDocumentProxy(bytes)
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false })

    const blocks: ParsedBlock[] = []
    let emptyPages = 0

    for (let i = 0; i < text.length; i++) {
      const pageText = text[i] ?? ''
      if (pageText.trim().length === 0) {
        emptyPages++
        continue
      }
      for (const paragraph of paragraphize(pageText)) {
        blocks.push({ text: paragraph, page: i + 1 })
      }
    }

    const warnings: string[] = []
    if (emptyPages > 0) {
      warnings.push(
        `${emptyPages}/${totalPages} 页没有可提取文本，可能是扫描件（需要 OCR 才能检索）`,
      )
    }

    let title: string | undefined
    try {
      const meta = await getMeta(pdf)
      const rawTitle = (meta.info as Record<string, unknown>).Title
      if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) title = rawTitle.trim()
    } catch (error) {
      // 元信息缺失不影响正文解析，只记一条调试日志
      const message = error instanceof Error ? error.message : String(error)
      warnings.push(`读取 PDF 元信息失败：${message}`)
    }

    return { blocks, pageCount: totalPages, title, warnings }
  } finally {
    await pdf.destroy()
  }
}
