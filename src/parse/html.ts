/**
 * HTML 解析：按标题层级建立章节路径，把表格按行拍平成文本。
 *
 * docx 也走这条路径：mammoth 先把 Word 转成 HTML，再复用这里的逻辑，
 * 这样两种格式的章节结构、表格处理方式完全一致。
 */

import { load } from 'cheerio'
import type { ParsedBlock } from '../types.ts'
import { tidyBlock } from './common.ts'

export interface ParsedHtml {
  blocks: ParsedBlock[]
  title?: string
}

/** 噪声元素：导航、页脚、脚本等，不进入知识库。 */
const NOISE = 'script, style, noscript, nav, footer, header, aside, form, iframe, svg'

/** 需要抽取的正文元素，按文档顺序返回。 */
const CONTENT = 'h1, h2, h3, h4, h5, h6, p, li, pre, blockquote, table'

/**
 * 解析 HTML 为块列表。
 *
 * @param html HTML 字符串
 * @returns 块列表与文档标题
 */
export function parseHtml(html: string): ParsedHtml {
  const $ = load(html)
  $(NOISE).remove()

  const title =
    tidyBlock($('title').first().text()) ||
    tidyBlock($('h1').first().text()) ||
    undefined

  const blocks: ParsedBlock[] = []
  let headingPath: string[] = []

  $(CONTENT).each((_, element) => {
    const tag = (element as { tagName?: string }).tagName?.toLowerCase() ?? ''
    if (tag.length === 0) return

    if (tag === 'table') {
      const rows: string[] = []
      $(element)
        .find('tr')
        .each((__, row) => {
          const cells = $(row)
            .find('th, td')
            .map((___, cell) => tidyBlock($(cell).text()))
            .get()
            .filter((cell) => cell.length > 0)
          if (cells.length > 0) rows.push(cells.join(' | '))
        })
      const text = rows.join('\n')
      if (text.length > 0) {
        blocks.push({ text, headingPath: headingPath.length > 0 ? [...headingPath] : undefined })
      }
      return
    }

    const text = tidyBlock($(element).text())
    if (text.length === 0) return

    if (/^h[1-6]$/.test(tag)) {
      const depth = Number(tag[1])
      headingPath = headingPath.slice(0, depth - 1)
      headingPath.push(text.slice(0, 80))
      blocks.push({ text, headingPath: [...headingPath] })
      return
    }

    // 避免父子元素重复抽取同一段文字
    if (tag === 'li' && $(element).find('li').length > 0) return
    if (tag === 'p' && $(element).closest('li, td, blockquote').length > 0) return

    blocks.push({ text, headingPath: headingPath.length > 0 ? [...headingPath] : undefined })
  })

  return { blocks, title }
}
