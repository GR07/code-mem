/**
 * 极简 JSON Schema 校验器。
 *
 * 只覆盖工具参数实际会用到的子集：type / required / properties / enum /
 * minimum / maximum / minLength / maxLength / pattern / items / additionalProperties。
 * 不追求完整实现，追求"错误信息能直接告诉模型怎么改"。
 */

export interface ValidationResult {
  ok: boolean
  errors: string[]
}

type Schema = Record<string, unknown>

function describeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** 校验一个值是否符合 schema。 */
export function validateValue(schema: unknown, value: unknown, path = '参数'): string[] {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return []
  const rule = schema as Schema
  const errors: string[] = []

  // type（允许 "integer" 与数组形式的联合类型）
  if (typeof rule.type === 'string') {
    const expected = rule.type
    const actual = describeType(value)
    const matches =
      expected === actual ||
      (expected === 'integer' && actual === 'number' && Number.isInteger(value)) ||
      (expected === 'number' && actual === 'number')
    if (!matches) {
      return [`${path} 应为 ${expected}，实际是 ${actual}`]
    }
  }

  if (Array.isArray(rule.enum) && !rule.enum.includes(value)) {
    errors.push(`${path} 必须是 ${rule.enum.map((item) => JSON.stringify(item)).join(' / ')} 之一`)
  }

  if (typeof value === 'string') {
    if (typeof rule.minLength === 'number' && value.length < rule.minLength) {
      errors.push(`${path} 长度不能少于 ${rule.minLength} 个字符`)
    }
    if (typeof rule.maxLength === 'number' && value.length > rule.maxLength) {
      errors.push(`${path} 长度不能超过 ${rule.maxLength} 个字符`)
    }
    if (typeof rule.pattern === 'string') {
      try {
        if (!new RegExp(rule.pattern).test(value)) errors.push(`${path} 不符合格式要求 ${rule.pattern}`)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        errors.push(`${path} 的校验规则本身不合法，已跳过`)
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof rule.minimum === 'number' && value < rule.minimum) {
      errors.push(`${path} 不能小于 ${rule.minimum}`)
    }
    if (typeof rule.maximum === 'number' && value > rule.maximum) {
      errors.push(`${path} 不能大于 ${rule.maximum}`)
    }
  }

  if (Array.isArray(value) && rule.items !== undefined) {
    value.forEach((item, index) => {
      errors.push(...validateValue(rule.items, item, `${path}[${index}]`))
    })
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const object = value as Record<string, unknown>
    const properties = (rule.properties ?? {}) as Record<string, Schema>
    const required = Array.isArray(rule.required) ? rule.required.filter((key): key is string => typeof key === 'string') : []

    for (const key of required) {
      if (!(key in object) || object[key] === undefined || object[key] === null) {
        errors.push(`缺少必填参数 ${key}`)
      }
    }

    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in object && object[key] !== undefined) {
        errors.push(...validateValue(propertySchema, object[key], `参数 ${key}`))
      }
    }

    if (rule.additionalProperties === false) {
      for (const key of Object.keys(object)) {
        if (!(key in properties)) errors.push(`不认识的参数 ${key}`)
      }
    }
  }

  return errors
}

/**
 * 校验工具参数。
 *
 * @param schema 工具的 JSON Schema（通常是 inputSchema/parameters）
 * @param value 模型传入的参数
 * @returns 是否通过，以及可直接回传给模型的中文错误列表
 */
export function validateArguments(schema: unknown, value: unknown): ValidationResult {
  if (schema === null || typeof schema !== 'object') return { ok: true, errors: [] }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: ['参数应为 JSON 对象'] }
  }
  const errors = validateValue(schema, value)
  return { ok: errors.length === 0, errors }
}
