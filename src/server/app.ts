/**
 * HTTP 服务：静态页面 + 问答接口。
 *
 * 两组接口：
 * - 单轮：POST /api/ask（只查知识库，方便对照与调试）
 * - 多轮：POST /api/chat + /api/sessions/*（带会话记忆的个人助理）
 * 两组都提供 SSE 流式版本，且走同一套引用逻辑。
 */

import path from 'node:path'
import { randomUUID } from 'node:crypto'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import type { Runtime } from '../runtime.ts'
import { log } from '../util/log.ts'

/** 带状态码的业务错误，交给统一错误中间件转成 JSON。 */
class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'HttpError'
  }
}

const MAX_QUESTION_LENGTH = 2000
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{6,64}$/

interface AskInput {
  question: string
  topK?: number
  rerank?: boolean
  sessionId?: string
}

/** 从请求体里取出问题与检索参数，做最小校验。 */
function readAskInput(body: unknown): AskInput {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '请求体必须是 JSON 对象')
  }
  const record = body as Record<string, unknown>

  const question = record.question
  if (typeof question !== 'string' || question.trim().length === 0) {
    throw new HttpError(400, 'question 不能为空')
  }
  if (question.length > MAX_QUESTION_LENGTH) {
    throw new HttpError(400, `question 太长（上限 ${MAX_QUESTION_LENGTH} 字符）`)
  }

  const topKRaw = record.topK
  let topK: number | undefined
  if (topKRaw !== undefined && topKRaw !== null) {
    if (typeof topKRaw !== 'number' || !Number.isInteger(topKRaw) || topKRaw < 1 || topKRaw > 20) {
      throw new HttpError(400, 'topK 必须是 1–20 的整数')
    }
    topK = topKRaw
  }

  const rerankRaw = record.rerank
  if (rerankRaw !== undefined && typeof rerankRaw !== 'boolean') {
    throw new HttpError(400, 'rerank 必须是布尔值')
  }

  const sessionIdRaw = record.sessionId
  let sessionId: string | undefined
  if (sessionIdRaw !== undefined && sessionIdRaw !== null) {
    if (typeof sessionIdRaw !== 'string' || !SESSION_ID_PATTERN.test(sessionIdRaw)) {
      throw new HttpError(400, 'sessionId 格式不合法')
    }
    sessionId = sessionIdRaw
  }

  return { question: question.trim(), topK, rerank: rerankRaw as boolean | undefined, sessionId }
}

/** 读取并校验会话 id 路由参数。 */
function readSessionId(req: Request): string {
  const id = req.params.id
  if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) {
    throw new HttpError(400, '会话 id 格式不合法')
  }
  return id
}

/**
 * 创建 Express 应用。
 *
 * @param runtime 已装配的运行时
 * @returns Express 实例（未监听端口）
 */
export function createApp(runtime: Runtime): express.Express {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '256kb' }))

  /** 等待用户确认的写操作（SSE 侧发起，/api/chat/confirm 落地） */
  const pendingConfirms = new Map<string, (approved: boolean) => void>()

  const publicDir = path.join(import.meta.dirname, '..', '..', 'public')
  app.use(express.static(publicDir, { extensions: ['html'] }))

  app.get('/api/health', (_req: Request, res: Response) => {
    const stats = runtime.index?.stats() ?? null
    res.json({
      ok: true,
      provider: runtime.config.provider,
      retriever: runtime.retriever.name,
      chatModel: runtime.chat.model,
      embedModel: runtime.embedder.model,
      dim: runtime.embedder.dim,
      retrievalMode: runtime.config.retrievalMode,
      rerankEnabled: runtime.config.rerank,
      topK: runtime.config.topK,
      index: stats,
      agent: {
        memoryScope: runtime.config.agent.memoryScope,
        memoryEntries: runtime.memory.size,
        recentTurns: runtime.config.agent.recentTurns,
        memoryBudgetTokens: runtime.config.agent.memoryBudgetTokens,
      },
      mcp: {
        enabled: runtime.config.mcp.enabled,
        tools: runtime.mcp.tools.length,
        servers: runtime.mcp.status.map((server) => ({
          name: server.name,
          status: server.status,
          tools: server.tools.length,
          error: server.error,
        })),
      },
      skills: {
        enabled: runtime.config.skills.enabled,
        router: runtime.config.skills.router,
        count: runtime.skills.size,
        ids: runtime.skills.all().map((skill) => skill.id),
      },
    })
  })

  app.get('/api/skills', (_req: Request, res: Response) => {
    res.json({
      enabled: runtime.config.skills.enabled,
      router: runtime.config.skills.router,
      skills: runtime.skills.all().map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        intents: skill.intents,
        retrieval: skill.retrieval,
        tools: skill.tools,
        isDefault: skill.isDefault,
        source: skill.source,
      })),
    })
  })

  app.get('/api/tools', (_req: Request, res: Response) => {
    res.json({
      total: runtime.toolbox.tools.length,
      sources: runtime.toolbox.sources,
    })
  })

  app.post('/api/chat/confirm', (req: Request, res: Response) => {
    const body = req.body as { id?: unknown; approved?: unknown } | undefined
    const id = typeof body?.id === 'string' ? body.id : ''
    const resolve = pendingConfirms.get(id)
    if (!resolve) {
      res.status(404).json({ error: '没有待确认的操作（可能已超时）' })
      return
    }
    pendingConfirms.delete(id)
    resolve(body?.approved === true)
    res.json({ ok: true })
  })

  app.get('/api/mcp', (_req: Request, res: Response) => {
    res.json({
      enabled: runtime.config.mcp.enabled,
      tools: runtime.mcp.tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
      })),
      servers: runtime.mcp.status,
    })
  })

  app.get('/api/docs', (_req: Request, res: Response) => {
    const docs = runtime.index?.manifest.docs ?? []
    res.json({
      docs: docs.map((doc) => ({
        docId: doc.docId,
        docTitle: doc.docTitle,
        sourcePath: doc.sourcePath,
        ext: doc.ext,
        chunkCount: doc.chunkCount,
        warnings: doc.warnings,
      })),
    })
  })

  // ---------- 会话 ----------

  app.get('/api/sessions', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ sessions: await runtime.sessions.list() })
    } catch (error) {
      next(error)
    }
  })

  app.post('/api/sessions', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const session = runtime.sessions.create()
      await runtime.sessions.save(session)
      res.status(201).json({ session })
    } catch (error) {
      next(error)
    }
  })

  app.get('/api/sessions/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const session = await runtime.sessions.load(readSessionId(req))
      if (!session) {
        throw new HttpError(404, '会话不存在')
      }
      res.json({ session })
    } catch (error) {
      next(error)
    }
  })

  app.delete('/api/sessions/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = readSessionId(req)
      // 会话文件与它的记忆条目是两套存储，必须一起删，否则留孤儿数据
      await runtime.sessions.delete(id)
      const memoryRemoved = await runtime.memory.removeBySession(id)
      res.json({ ok: true, memoryRemoved })
    } catch (error) {
      next(error)
    }
  })

  // ---------- 单轮：只查知识库 ----------

  app.post('/api/ask', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = readAskInput(req.body)
      const result = await runtime.answers.ask(input.question, {
        topK: input.topK,
        rerank: input.rerank,
      })
      res.json(result)
    } catch (error) {
      next(error)
    }
  })

  app.post('/api/ask/stream', async (req: Request, res: Response, next: NextFunction) => {
    let input: AskInput
    try {
      input = readAskInput(req.body)
    } catch (error) {
      next(error)
      return
    }

    const stream = openEventStream(res)
    try {
      for await (const event of runtime.answers.askStream(input.question, {
        topK: input.topK,
        rerank: input.rerank,
        signal: stream.signal,
      })) {
        stream.send(event)
      }
    } catch (error) {
      handleStreamError(error, stream)
    } finally {
      res.end()
    }
  })

  // ---------- 多轮：带会话记忆 ----------

  app.post('/api/chat', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = readAskInput(req.body)
      const result = await runtime.agent.ask(input.sessionId, input.question, {
        topK: input.topK,
        rerank: input.rerank,
        // 非流式没法弹确认框：配了需要确认时一律拒绝写操作
        confirmTool: async () => !runtime.config.hostTools.confirmWrites,
      })
      res.json(result)
    } catch (error) {
      next(error)
    }
  })

  app.post('/api/chat/stream', async (req: Request, res: Response, next: NextFunction) => {
    let input: AskInput
    try {
      input = readAskInput(req.body)
    } catch (error) {
      next(error)
      return
    }

    const stream = openEventStream(res)
    // 写操作确认：把问题推给前端，等 /api/chat/confirm 回来；没人回应按拒绝处理
    const confirmTool = async (request: { name: string; args: Record<string, unknown> }): Promise<boolean> => {
      if (!runtime.config.hostTools.confirmWrites) return true
      const id = randomUUID()
      const decision = new Promise<boolean>((resolve) => {
        pendingConfirms.set(id, resolve)
        setTimeout(() => {
          if (pendingConfirms.delete(id)) resolve(false)
        }, 120_000).unref()
      })
      stream.send({ type: 'confirm', id, tool: request.name, args: request.args })
      return decision
    }

    try {
      for await (const event of runtime.agent.askStream(input.sessionId, input.question, {
        topK: input.topK,
        rerank: input.rerank,
        confirmTool,
        signal: stream.signal,
      })) {
        stream.send(event)
      }
    } catch (error) {
      handleStreamError(error, stream)
    } finally {
      res.end()
    }
  })

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: `接口不存在：${req.method} ${req.path}` })
  })

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    log.error(`请求处理失败：${message}`)
    if (res.headersSent) {
      res.end()
      return
    }
    res.status(500).json({ error: message })
  })

  return app
}

/** 打开一个 SSE 流，并给出"客户端断开"对应的中止信号。 */
function openEventStream(res: Response): { signal: AbortSignal; send: (payload: unknown) => void } {
  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders()

  const controller = new AbortController()
  // 必须监听 res 而不是 req：req 的 close 在请求体读完时就会触发，
  // 会把还在等模型返回的流式响应自己掐断（表现是 200 + 空 body）。
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })

  return {
    signal: controller.signal,
    send: (payload: unknown) => {
      if (res.writableEnded || res.destroyed) return
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    },
  }
}

/** 流式过程中出错：客户端还在就把错误发出去，已经断开就只记日志。 */
function handleStreamError(error: unknown, stream: { signal: AbortSignal; send: (payload: unknown) => void }): void {
  if (stream.signal.aborted) return
  const message = error instanceof Error ? error.message : String(error)
  log.warn(`流式问答失败：${message}`)
  stream.send({ type: 'error', message })
}
