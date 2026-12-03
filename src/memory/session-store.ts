/**
 * 会话存储：一个会话一个 JSON 文件，按需加载。
 *
 * 不用数据库的理由和向量库一样：会话数量是"个人级"的（几十到几百个），
 * 纯文件更好检查、更好备份、也更容易让初学者看清楚"记忆到底存成了什么"。
 */

import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { ensureDir, exists, remove, writeJson } from '../util/fs.ts'
import type { Session, SessionSummary } from './types.ts'

/** 会话 id 的合法形态：防止拼路径时被注入 `../`。 */
const ID_PATTERN = /^[a-zA-Z0-9_-]{6,64}$/

export class SessionStore {
  private readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  /** 会话文件目录。 */
  get directory(): string {
    return this.dir
  }

  /**
   * 列出全部会话（按更新时间倒序）。
   *
   * @returns 会话摘要列表
   */
  async list(): Promise<SessionSummary[]> {
    if (!(await exists(this.dir))) return []
    const files = (await readdir(this.dir)).filter((name) => name.endsWith('.json'))
    const sessions: SessionSummary[] = []

    for (const file of files) {
      const session = await this.read(path.join(this.dir, file))
      if (!session) continue
      sessions.push({
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        turnCount: session.turns.length,
        hasSummary: session.summary.length > 0,
      })
    }

    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /**
   * 读取一个会话。
   *
   * @param id 会话 id
   * @returns 会话；不存在或 id 非法时返回 null
   */
  async load(id: string): Promise<Session | null> {
    if (!ID_PATTERN.test(id)) return null
    return this.read(path.join(this.dir, `${id}.json`))
  }

  /**
   * 保存会话（不存在则创建）。
   *
   * @param session 会话对象
   */
  async save(session: Session): Promise<void> {
    if (!ID_PATTERN.test(session.id)) throw new Error(`非法的会话 id：${session.id}`)
    await ensureDir(this.dir)
    await writeJson(path.join(this.dir, `${session.id}.json`), session)
  }

  /**
   * 删除会话。
   *
   * @param id 会话 id
   */
  async delete(id: string): Promise<void> {
    if (!ID_PATTERN.test(id)) return
    await remove(path.join(this.dir, `${id}.json`))
  }

  /**
   * 新建一个空会话。
   *
   * @returns 尚未落盘的会话对象
   */
  create(): Session {
    const now = new Date().toISOString()
    return {
      id: `s-${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      title: '新对话',
      createdAt: now,
      updatedAt: now,
      turns: [],
      summary: '',
      summaryUpTo: 0,
      stats: { compressions: 0, promptTokens: 0, completionTokens: 0 },
    }
  }

  private async read(file: string): Promise<Session | null> {
    try {
      const raw = await readFile(file, 'utf8')
      return JSON.parse(raw) as Session
    } catch (error) {
      // 文件损坏不影响其它会话可用，按"不存在"处理并继续
      const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined
      if (code === 'ENOENT') return null
      return null
    }
  }
}
