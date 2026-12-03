/**
 * HTTP 层测试：真的起一个服务、真的发请求，验证 SSE 能推完。
 *
 * 这里刻意用一个"慢检索器"（30ms）：如果服务端错误地把请求结束当成客户端断开，
 * 就会在第一个事件发出前中止，测试能稳定复现这类问题。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { PersonalAgent } from '../src/agent/agent.ts'
import { AnswerService } from '../src/answer/answerer.ts'
import { parseConfig } from '../src/config.ts'
import type { ChatModel, ChatStreamEvent } from '../src/llm/chat.ts'
import { MockEmbedder } from '../src/llm/embedder.ts'
import { MemoryIndex } from '../src/memory/memory-index.ts'
import { SessionStore } from '../src/memory/session-store.ts'
import { McpRegistry } from '../src/mcp/registry.ts'
import { HostToolRegistry, Toolbox } from '../src/tools/toolbox.ts'
import { SkillRegistry } from '../src/skills/loader.ts'
import { createApp } from '../src/server/app.ts'
import type { Runtime } from '../src/runtime.ts'
import type { Retriever } from '../src/retrieve/types.ts'
import type { Chunk, Hit } from '../src/types.ts'

const CONFIG = parseConfig({ RAG_PROVIDER: 'mock' })

function makeHit(): Hit {
  const chunk: Chunk = {
    chunkId: 'c1',
    docId: 'doc',
    docTitle: '部署指南',
    sourcePath: '01-部署指南.md',
    index: 0,
    text: 'AURORA_DB_URL 是必填项。',
    embedText: '部署指南\nAURORA_DB_URL 是必填项。',
    contentHash: 'c1',
    locator: {},
    locatorLabel: '§ 环境变量',
    charCount: 12,
  }
  return { chunk, score: 0.9, scores: { dense: 0.9 } }
}

const slowRetriever: Retriever = {
  name: 'slow-fake',
  async search(_question, options = {}) {
    // 刻意像真实 fetch 一样响应取消：如果服务端错误地提前 abort，这里会抛出，
    // 表现就是"200 + 空 body"，与线上真实故障一致。
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 300)
      options.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new DOMException('This operation was aborted', 'AbortError'))
      })
    })
    return [makeHit()]
  },
}

const chat: ChatModel = {
  model: 'fake-chat',
  async complete() {
    return {
      text: '必填[1]。',
      reasoning: '',
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
      finishReason: 'stop',
    }
  },
  async *stream(): AsyncGenerator<ChatStreamEvent, void, void> {
    await new Promise((resolve) => setTimeout(resolve, 10))
    yield { type: 'delta', text: '必填' }
    yield { type: 'delta', text: '[1]。' }
    yield { type: 'usage', usage: { promptTokens: 1, completionTokens: 1 } }
  },
}

async function makeRuntime(root: string): Promise<Runtime> {
  const embedder = new MockEmbedder(64)
  const sessions = new SessionStore(path.join(root, 'sessions'))
  const memory = await MemoryIndex.open(path.join(root, 'sessions', '_memory'), embedder)
  const agent = new PersonalAgent({
    config: CONFIG,
    chat,
    retriever: slowRetriever,
    embedder,
    sessions,
    memory,
  })
  return {
    config: CONFIG,
    embedder,
    chat,
    retriever: slowRetriever,
    answers: new AnswerService({ retriever: slowRetriever, chat, config: CONFIG }),
    sessions,
    memory,
    agent,
    mcp: new McpRegistry(),
    toolbox: new Toolbox({ mcp: new McpRegistry(), host: new HostToolRegistry() }),
    skills: new SkillRegistry(),
  }
}

async function withServer(
  fn: (baseUrl: string, runtime: Runtime) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'ragkb-srv-'))
  const runtime = await makeRuntime(root)
  const app = createApp(runtime)
  const server: Server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance))
  })
  const { port } = server.address() as AddressInfo
  try {
    await fn(`http://127.0.0.1:${port}`, runtime)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}

async function postJson(baseUrl: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('HTTP：流式接口能把事件完整推完（不会把自己掐断）', async () => {
  await withServer(async (baseUrl) => {
    const response = await postJson(baseUrl, '/api/ask/stream', { question: '怎么部署？' })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)

    const text = await response.text()
    const events = text
      .split('\n\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line.replace(/^data: /, '')) as { type: string; result?: { answer: string } })

    assert.ok(events.some((event) => event.type === 'retrieved'), '应当先推召回结果')
    assert.ok(events.some((event) => event.type === 'delta'), '应当推增量文本')
    const final = events.find((event) => event.type === 'final')
    assert.ok(final, '应当推送最终结果')
    assert.equal(final.result?.answer, '必填[1]。')
  })
})

test('HTTP：非流式接口返回结构化结果', async () => {
  await withServer(async (baseUrl) => {
    const response = await postJson(baseUrl, '/api/ask', { question: '怎么部署？' })
    assert.equal(response.status, 200)
    const payload = (await response.json()) as {
      answer: string
      references: unknown[]
      stats: { retriever: string }
    }
    assert.equal(payload.stats.retriever, 'slow-fake')
    assert.ok(Array.isArray(payload.references))
  })
})

test('HTTP：非法请求返回 400 而不是 500', async () => {
  await withServer(async (baseUrl) => {
    const response = await postJson(baseUrl, '/api/ask', { question: '' })
    assert.equal(response.status, 400)

    const tooBig = await postJson(baseUrl, '/api/ask', { question: 'x'.repeat(2001) })
    assert.equal(tooBig.status, 400)
  })
})

test('HTTP：删除会话时一并删除它的记忆条目', async () => {
  await withServer(async (baseUrl, runtime) => {
    const created = await postJson(baseUrl, '/api/sessions', {})
    const payload = (await created.json()) as { session: { id: string } }
    const sessionId = payload.session.id

    await runtime.memory.add([
      {
        id: 'm-delete-me',
        sessionId,
        sessionTitle: '待删除会话',
        createdAt: new Date().toISOString(),
        turnIds: ['t1', 't2'],
        text: '用户：我的项目叫什么？\n助理：Aurora。',
        tokens: 20,
      },
    ])
    assert.equal(runtime.memory.size, 1)

    const response = await fetch(`${baseUrl}/api/sessions/${sessionId}`, { method: 'DELETE' })
    assert.equal(response.status, 200)
    const body = (await response.json()) as { ok: boolean; memoryRemoved: number }
    assert.equal(body.memoryRemoved, 1, '删除会话应当同时删掉它的记忆条目')
    assert.equal(runtime.memory.size, 0)

    const missing = await fetch(`${baseUrl}/api/sessions/${sessionId}`)
    assert.equal(missing.status, 404, '会话文件也应当被删除')
  })
})