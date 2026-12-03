/**
 * 技能加载：`skills/*.md`，YAML frontmatter + 正文。
 *
 * 只支持一层扁平字段，够用且不用引入 YAML 依赖：
 * ```
 * ---
 * id: retrieval-qa
 * name: 检索与查询
 * intents: 是什么, 为什么, 默认值
 * rewrite: true
 * ---
 * （正文：注入系统提示词的流程与规范）
 * ```
 */

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { exists } from '../util/fs.ts'
import type { SkillDefinition, SkillRetrieval } from './types.ts'

type Meta = Record<string, string>

/** 解析 frontmatter 的 `key: value`；列表用英文逗号分隔。 */
function parseMeta(block: string): Meta {
  const meta: Meta = {}
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf(':')
    if (index <= 0) continue
    const key = trimmed.slice(0, index).trim()
    const value = trimmed.slice(index + 1).trim()
    if (key.length > 0) meta[key] = value
  }
  return meta
}

function readBool(meta: Meta, key: string, fallback: boolean): boolean {
  const value = meta[key]
  if (value === undefined) return fallback
  return ['true', '1', 'yes', 'on'].includes(value.toLowerCase())
}

function readList(meta: Meta, key: string): string[] {
  const value = meta[key]
  if (value === undefined || value.length === 0) return []
  return value
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * 解析单个技能文件。
 *
 * @param content 文件内容
 * @param source 相对路径（用于报错与展示）
 * @returns 技能定义
 * @throws 缺少 frontmatter 或必填字段时
 */
export function parseSkill(content: string, source: string): SkillDefinition {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content.trimStart())
  if (!match) throw new Error(`${source} 缺少 frontmatter（文件应以 --- 开头）`)

  const meta = parseMeta(match[1] ?? '')
  const body = (match[2] ?? '').trim()

  const id = meta.id?.trim()
  const name = meta.name?.trim()
  if (!id || !name) throw new Error(`${source} 缺少必填字段 id / name`)

  const retrieval: SkillRetrieval = {
    // 默认值按"检索技能"来：改写开、混合开、重排关（重排多一次模型调用）
    rewrite: readBool(meta, 'rewrite', true),
    hybrid: readBool(meta, 'hybrid', true),
    rerank: readBool(meta, 'rerank', false),
    kb: readBool(meta, 'kb', true),
  }

  return {
    id,
    name,
    description: meta.description?.trim() ?? '',
    intents: readList(meta, 'intents'),
    retrieval,
    tools: readList(meta, 'tools'),
    noteOnEmpty: readBool(meta, 'note-on-empty', false),
    isDefault: readBool(meta, 'default', false),
    body,
    source,
  }
}

/** 技能注册表。 */
export class SkillRegistry {
  private readonly skills: SkillDefinition[]

  constructor(skills: readonly SkillDefinition[] = []) {
    this.skills = [...skills]
  }

  /**
   * 从目录加载所有技能（按文件名排序，保证路由稳定）。
   *
   * @param dir 技能目录
   * @returns 注册表；目录不存在时为空
   */
  static async load(dir: string): Promise<SkillRegistry> {
    if (!(await exists(dir))) return new SkillRegistry()
    const files = (await readdir(dir)).filter((name) => name.endsWith('.md')).sort()
    const skills: SkillDefinition[] = []

    for (const file of files) {
      const full = path.join(dir, file)
      const content = await readFile(full, 'utf8')
      try {
        skills.push(parseSkill(content, file))
      } catch (error) {
        // 单个技能文件写错不应该拖垮整站，跳过并留痕
        console.warn(`[skills] 跳过 ${file}：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    return new SkillRegistry(skills)
  }

  all(): SkillDefinition[] {
    return [...this.skills]
  }

  get size(): number {
    return this.skills.length
  }

  find(id: string): SkillDefinition | undefined {
    return this.skills.find((skill) => skill.id === id)
  }
}
