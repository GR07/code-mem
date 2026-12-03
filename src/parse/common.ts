/**
 * 解析器公共工具：文本块规整与段落切分。
 *
 * 规整的原则是"只去掉没有信息量的空白"：保留行首缩进（代码块、表格对齐需要），
 * 去掉行尾空白，丢弃首尾空行，连续空行压成一个。
 */

/** 规整一个文本块。 */
export function tidyBlock(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))

  while (lines.length > 0 && (lines[0] ?? '').trim() === '') lines.shift()
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop()

  const out: string[] = []
  for (const line of lines) {
    const previous = out[out.length - 1]
    if (line.trim() === '' && previous !== undefined && previous.trim() === '') continue
    out.push(line)
  }
  return out.join('\n').trim()
}

/** 按空行切段；每段都已规整，空段被丢弃。 */
export function paragraphize(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((piece) => tidyBlock(piece))
    .filter((piece) => piece.length > 0)
}

/** 去掉 UTF-8 BOM，否则第一个标题或字符会带不可见前缀。 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}
