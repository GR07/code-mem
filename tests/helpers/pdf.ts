/**
 * 生成一个最小但合法的多页 PDF，用作解析测试的固定输入。
 *
 * 手工构造而不是引入 pdfkit：只为了一个测试夹具装一个生成库不划算，而 PDF 的
 * 基本结构（对象 + xref 表）本身并不复杂。文本只用 ASCII，避免字体编码问题。
 */

/**
 * 构造 PDF 字节。
 *
 * @param pages 每一页要绘制的文本（仅支持 ASCII）
 * @returns PDF 文件内容
 */
export function buildPdf(pages: readonly string[]): Uint8Array {
  const fontObject = 3
  const firstPageObject = 4
  const objects = new Map<number, string>()

  const pageObjects = pages.map((_, index) => firstPageObject + index * 2)
  const contentObjects = pages.map((_, index) => firstPageObject + index * 2 + 1)

  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>')
  objects.set(
    2,
    `<< /Type /Pages /Kids [${pageObjects.map((num) => `${num} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  )
  objects.set(fontObject, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')

  pages.forEach((text, index) => {
    const pageNumber = pageObjects[index] as number
    const contentNumber = contentObjects[index] as number
    objects.set(
      pageNumber,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentNumber} 0 R >>`,
    )
    const escaped = text.replace(/([\\()])/g, '\\$1')
    const stream = `BT /F1 18 Tf 72 742 Td (${escaped}) Tj ET`
    objects.set(contentNumber, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  })

  const maxObject = Math.max(...objects.keys())
  const parts: string[] = ['%PDF-1.4\n']
  const offsets = new Map<number, number>()
  let offset = parts[0]?.length ?? 0

  for (let number = 1; number <= maxObject; number++) {
    const body = objects.get(number)
    if (body === undefined) continue
    offsets.set(number, offset)
    const serialized = `${number} 0 obj\n${body}\nendobj\n`
    parts.push(serialized)
    offset += serialized.length
  }

  const xrefOffset = offset
  const xrefLines = [`xref\n0 ${maxObject + 1}\n`, '0000000000 65535 f \n']
  for (let number = 1; number <= maxObject; number++) {
    const position = offsets.get(number) ?? 0
    xrefLines.push(`${String(position).padStart(10, '0')} 00000 n \n`)
  }
  parts.push(xrefLines.join(''))

  const trailer = `trailer\n<< /Size ${maxObject + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(trailer)

  return Buffer.from(parts.join(''), 'latin1')
}
