/**
 * 纯文本解析：按空行分段，并记录行号范围。
 *
 * 行号是 txt 唯一可靠的定位方式，引用里显示「第 12–18 行」，用户可以直接跳转。
 */

import type { ParsedBlock } from '../types.ts'
import { stripBom, tidyBlock } from './common.ts'

/**
 * 解析纯文本。
 *
 * @param source 文本内容
 * @returns 段落块列表（带行号）
 */
export function parsePlainText(source: string): ParsedBlock[] {
  const lines = stripBom(source).replace(/\r\n?/g, '\n').split('\n')
  const blocks: ParsedBlock[] = []

  let buffer: string[] = []
  let start = 0

  const flush = (endLine: number): void => {
    if (buffer.length === 0) return
    const text = tidyBlock(buffer.join('\n'))
    if (text.length > 0) {
      blocks.push({ text, lineStart: start + 1, lineEnd: endLine })
    }
    buffer = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (line.trim() === '') {
      flush(i)
      continue
    }
    if (buffer.length === 0) start = i
    buffer.push(line)
  }

  flush(lines.length)
  return blocks
}
