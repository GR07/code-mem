/**
 * 内置宿主工具：演示"查询 / 读写"三类真实操作。
 *
 * 三个工具都限制在 data 目录内（路径穿越会被拒绝），写操作标记 `write: true`，
 * 由上层先向用户确认再执行。
 */

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { ensureDir, writeFileAtomic } from '../util/fs.ts'
import type { HostTool } from './types.ts'
import { defineTool } from './types.ts'

export interface BuiltinToolOptions {
  /** 允许读写的根目录（通常是项目下的 data） */
  dataDir: string
  /** 单次读取最多返回多少字符 */
  maxReadChars?: number
}

/** 把相对路径解析到根目录内，越界直接报错。 */
function resolveInside(root: string, relative: string): string {
  const resolved = path.resolve(root, relative)
  if (!resolved.startsWith(root + path.sep) && resolved !== root) {
    throw new Error('只能访问数据目录内的文件')
  }
  return resolved
}

/** 文件名安全化：去掉路径分隔符与危险字符。 */
function toFileName(title: string): string {
  const base = title
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '-')
    .slice(0, 60)
  return base.length > 0 ? base : 'note'
}

/**
 * 创建内置工具集合。
 *
 * @param options 数据目录与读取上限
 * @returns 宿主工具数组
 */
export function createBuiltinTools(options: BuiltinToolOptions): HostTool[] {
  const root = path.resolve(options.dataDir)
  const notesDir = path.join(root, 'notes')
  const maxReadChars = options.maxReadChars ?? 6000

  return [
    defineTool({
      name: 'read_file',
      description:
        '读取数据目录下的文本文件全文（相对路径，例如 docs/4.位置编码.md）。需要通读整篇、而不是只看检索片段时使用。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对 data 目录的路径，例如 docs/9.PromptCache.md' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const relative = String(args.path ?? '').trim()
        if (relative.length === 0) return { ok: false, text: 'path 不能为空' }
        try {
          const text = await readFile(resolveInside(root, relative), 'utf8')
          return {
            ok: true,
            text:
              text.length > maxReadChars
                ? `${text.slice(0, maxReadChars)}\n\n…（已截断，原文 ${text.length} 字）`
                : text,
          }
        } catch (error) {
          const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined
          if (code === 'ENOENT') return { ok: false, text: `文件不存在：${relative}` }
          return { ok: false, text: error instanceof Error ? error.message : String(error) }
        }
      },
    }),

    defineTool({
      name: 'list_notes',
      description: '列出已经保存的笔记文件名。写入前可以先用它看看有没有同名笔记。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        try {
          const files = (await readdir(notesDir)).filter((name) => name.endsWith('.md')).sort()
          return files.length === 0
            ? { ok: true, text: '（还没有笔记）' }
            : { ok: true, text: files.map((name) => `- ${name}`).join('\n') }
        } catch (error) {
          const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined
          if (code === 'ENOENT') return { ok: true, text: '（还没有笔记）' }
          return { ok: false, text: error instanceof Error ? error.message : String(error) }
        }
      },
    }),

    defineTool({
      name: 'write_note',
      description:
        '把一段内容保存成笔记（写入 data/notes 目录）。这是写操作：调用时宿主会弹确认框由用户决定，直接调用即可，不要在回答里再问一遍。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '笔记标题，会作为文件名', minLength: 1, maxLength: 60 },
          content: { type: 'string', description: '笔记正文（Markdown）', minLength: 1 },
        },
        required: ['title', 'content'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const title = String(args.title ?? '').trim()
        const content = String(args.content ?? '')
        if (title.length === 0 || content.length === 0) {
          return { ok: false, text: '标题和正文都不能为空' }
        }
        await ensureDir(notesDir)
        const file = path.join(notesDir, `${toFileName(title)}.md`)
        const body = `# ${title}\n\n> 由助手写入 · ${new Date().toLocaleString('zh-CN', { hour12: false })}\n\n${content}\n`
        await writeFileAtomic(file, body)
        return { ok: true, text: `已写入 ${path.relative(root, file)}（${body.length} 字）` }
      },
    }),
  ]
}
