/**
 * 宽松 JSON 解析：模型输出经常带 ```json 围栏或前后解释文字。
 *
 * 只做两件事：剥掉代码围栏、截取第一个 `{` 到最后一个 `}`。
 * 解析失败返回 null，由调用方降级，而不是抛异常打断整条链路。
 */

/**
 * 尝试从任意文本中解析出 JSON 对象。
 *
 * @param text 模型输出
 * @returns 解析出的对象；失败返回 null
 */
export function parseLooseJson<T>(text: string): T | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim()

  const candidates = [unfenced]
  const start = unfenced.indexOf('{')
  const end = unfenced.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(unfenced.slice(start, end + 1))

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as T
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch (error) {
      // 逐个候选尝试，全部失败由调用方降级处理
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return null
}
