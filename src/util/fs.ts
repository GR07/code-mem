/**
 * 文件工具：遍历、原子写入、JSON 读写。
 *
 * 索引写入必须原子：先写临时文件再 rename，避免进程被 Ctrl+C 打断后
 * 留下半个索引让下次启动直接崩掉。
 */

import { constants } from 'node:fs'
import { access, mkdir, readFile, readdir, rename, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'

/** 目录是否存在。 */
export async function exists(target: string): Promise<boolean> {
  try {
    await access(target, constants.F_OK)
    return true
  } catch (error) {
    // 只可能是"不存在"或权限不足，两种情况都按不存在处理
    if (typeof error === 'object' && error !== null && 'code' in error) return false
    throw error
  }
}

/** 递归创建目录（已存在时静默成功）。 */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

export interface WalkOptions {
  /** 只返回这些扩展名（小写、带点），为空表示全部 */
  exts?: readonly string[]
  /** 跳过的目录名，默认跳过隐藏目录与 node_modules */
  skipDirs?: readonly string[]
}

/**
 * 递归列出目录下的文件（绝对路径，按字典序排序，保证入库顺序稳定）。
 *
 * @param root 根目录
 * @param options 过滤条件
 * @returns 文件绝对路径列表
 */
export async function walkFiles(root: string, options: WalkOptions = {}): Promise<string[]> {
  const skip = new Set(options.skipDirs ?? ['node_modules', '__pycache__', '.git'])
  const exts = options.exts?.map((e) => e.toLowerCase())
  const out: string[] = []

  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue
        await visit(full)
      } else if (entry.isFile()) {
        if (exts && !exts.includes(path.extname(entry.name).toLowerCase())) continue
        out.push(full)
      }
    }
  }

  await visit(root)
  return out.sort((a, b) => a.localeCompare(b))
}

/** 原子写入：同目录临时文件 + rename。 */
export async function writeFileAtomic(target: string, data: string | Uint8Array): Promise<void> {
  await ensureDir(path.dirname(target))
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, data)
  await rename(temp, target)
}

/** 读取 JSON，文件不存在时返回 null。 */
export async function readJson<T>(target: string): Promise<T | null> {
  if (!(await exists(target))) return null
  const raw = await readFile(target, 'utf8')
  return JSON.parse(raw) as T
}

/** 写入 JSON（2 空格缩进，便于人工检查索引清单）。 */
export async function writeJson(target: string, value: unknown): Promise<void> {
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`)
}

/** 删除文件或目录，不存在时静默成功。 */
export async function remove(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true })
}
