/**
 * Markdown 解析：按标题切成小节，把"章节路径"写进每个块。
 *
 * 章节路径是引用可读性的关键：用户看到的不是"某文档第 42 个片段"，而是
 * 「部署 > 3.2 环境变量」，这比页码更好理解，也更容易判断回答是否可信。
 */

import type { ParsedBlock } from '../types.ts'
import { stripBom, tidyBlock } from './common.ts'

export interface ParsedMarkdown {
  blocks: ParsedBlock[]
  title?: string
}

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/
const FENCE = /^[ \t]*(```|~~~)/

/**
 * 解析 Markdown。
 *
 * - 标题行本身也作为一个块保存，这样切块时小节的标题会出现在块首，有助于问答；
 * - 代码围栏内的 `#` 不算标题；
 * - 表格、列表保持原文，交给切块阶段按行/句处理。
 *
 * @param source Markdown 文本
 * @returns 块列表与一级标题
 */
export function parseMarkdown(source: string): ParsedMarkdown {
  const lines = stripBom(source).replace(/\r\n?/g, '\n').split('\n')
  const blocks: ParsedBlock[] = []

  let headingPath: string[] = []
  let title: string | undefined
  let buffer: string[] = []
  let blockStart = 0
  let inFence = false

  const flush = (endLine: number): void => {
    if (buffer.length === 0) return
    const text = tidyBlock(buffer.join('\n'))
    if (text.length > 0) {
      blocks.push({
        text,
        headingPath: headingPath.length > 0 ? [...headingPath] : undefined,
        lineStart: blockStart + 1,
        lineEnd: endLine,
      })
    }
    buffer = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const isFence = FENCE.test(line)

    if (isFence) {
      if (buffer.length === 0) blockStart = i
      buffer.push(line)
      inFence = !inFence
      continue
    }

    if (!inFence) {
      const heading = HEADING.exec(line)
      if (heading) {
        flush(i)
        const depth = (heading[1] ?? '#').length
        const text = (heading[2] ?? '').trim()
        if (text.length > 0) {
          headingPath = headingPath.slice(0, depth - 1)
          headingPath.push(text)
          if (title === undefined && depth === 1) title = text
          blocks.push({
            text,
            headingPath: [...headingPath],
            lineStart: i + 1,
            lineEnd: i + 1,
          })
        }
        continue
      }

      if (line.trim() === '') {
        flush(i)
        continue
      }
    }

    if (buffer.length === 0) blockStart = i
    buffer.push(line)
  }

  flush(lines.length)
  return { blocks, title }
}
