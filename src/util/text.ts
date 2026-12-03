/**
 * 文本工具：句子切分、token 估算、空白归一化。
 *
 * 这些函数是切块与预算控制的基础，都属于纯函数，便于单独测试。
 */

/** 句子终止符。中文标点与英文标点混用是文档解析的常态，所以两套都要认。 */
const HARD_BREAK = new Set(['。', '！', '？', '；', '!', '?', ';', '…'])

/**
 * 把一段文本切成句子级片段，供切块时"按句子装填"使用。
 *
 * 规则：
 * - 中文句末标点、换行符处断开；
 * - 英文句点在"后面是空白 + 前面不是数字"时断开（避免把 3.5、v4.1 切碎）；
 * - 保留标点，拼接后能近似还原原文。
 *
 * @param text 原始文本
 * @returns 句子数组，已去掉首尾空白并丢弃空串
 */
export function splitSentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    let brk = HARD_BREAK.has(ch) || ch === '\n'
    if (!brk && ch === '.') {
      const next = text[i + 1]
      const prev = text[i - 1] ?? ''
      const followedBySpace = next === undefined || /\s/.test(next)
      brk = followedBySpace && i - start > 1 && !/\d/.test(prev)
    }
    if (brk) {
      const piece = text.slice(start, i + 1).trim()
      if (piece.length > 0) out.push(piece)
      start = i + 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail.length > 0) out.push(tail)
  return out
}

/**
 * 估算 token 数：中日韩字符按 1 token/字，其它字符按 4 字符/token。
 *
 * 只用于"切块大小是否超限"的粗估，不用于计费，所以刻意保持廉价。
 *
 * @param text 文本
 * @returns 估算的 token 数
 */
export function approxTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x3000 && code <= 0x9fff) cjk++
    else other++
  }
  return cjk + Math.ceil(other / 4)
}

/** 折叠多余空白：行内连续空格压成一个，连续空行压成一个换行，便于展示与比较。 */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 截断到指定字符数，超出时补省略号（用于日志与提示词里的原文预览）。 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

/** 把多行文本压成一行，用于日志与卡片标题。 */
export function oneLine(text: string, max = 160): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), max)
}
