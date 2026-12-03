/**
 * 哈希工具：给文档、片段生成稳定 ID，用于增量入库与去重。
 */

import { createHash } from 'node:crypto'

/** 返回十六进制 sha1，默认取前 16 位（对本项目的数据量足够避免碰撞）。 */
export function sha1(input: string | Uint8Array, length = 16): string {
  return createHash('sha1').update(input).digest('hex').slice(0, length)
}

/** 文档级 ID：由相对路径决定，文件移动内容不变则 ID 变化，属于预期行为。 */
export function docIdFromPath(relativePath: string): string {
  return sha1(relativePath, 10)
}
