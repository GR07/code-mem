/**
 * 会话记忆的单元与集成测试。
 *
 * 集成用例刻意把预算调到很小，逼出"压缩 → 记忆入库 → 下轮按需召回"这条链路，
 * 因为这是整个个人助理功能里最容易悄悄坏掉的部分。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PersonalAgent } from '../src/agent/agent.ts'
import { buildAgentMessages } from '../src/agent/agent-context.ts'
import { parseConfig } from '../src/config.ts'
import { MockChat } from '../src/llm/chat.ts'
import type { ChatModel, ChatStreamEvent } from '../src/llm/chat.ts'
import { MockEmbedder } from '../src/llm/embedder.ts'
import { compressSession } from '../src/memory/compressor.ts'
import { MemoryIndex } from '../src/memory/memory-index.ts'
import { SessionStore } from '../src/memory/session-store.ts'
import type { ChatTurn, MemoryEntry } from '../src/memory/types.ts'
import type { Retriever } from '../src/retrieve/types.ts'
import type { Chunk, Hit } from '../src/types.ts'

function makeTurn(role: ChatTurn['role'], content: string): ChatTurn {
  return {
    id: `t-${Math.random().toString(36).slice(2, 10)}`,
    role,
    content,
    createdAt: new Date().toISOString(),
    tokens: Math.ceil(content.length / 1.5),
  }
}

function makeEntry(id: string, sessionId: string, text: string): MemoryEntry {
  return {
    id,
    sessionId,
    sessionTitle: `会话 ${sessionId}`,
    createdAt: new Date().toISOString(),
    turnIds: [`t-${id}`],
    text,
    tokens: Math.ceil(text.length / 1.5),
  }
}

function makeHit(chunkId: string, text: string): Hit {
  const chunk: Chunk = {
    chunkId,
    docId: 'doc',
    docTitle: '位置编码',
    sourcePath: '4.位置编码.md',
    index: 0,
    text,
    embedText: text,
    contentHash: chunkId,
    locator: {},
    locatorLabel: '第 1–3 行',
    charCount: text.length,
  }
  return { chunk, score: 0.8, scores: { dense: 0.8 } }
}

test('会话存储：创建、保存、读取、列表与删除', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-sessions-'))
  try {
    const store = new SessionStore(dir)
    const session = store.create()
    session.title = '测试会话'
    session.turns.push(makeTurn('user', '你好'))
    await store.save(session)

    const loaded = await store.load(session.id)
    assert.equal(loaded?.title, '测试会话')
    assert.equal(loaded?.turns.length, 1)

    const list = await store.list()
    assert.equal(list.length, 1)
    assert.equal(list[0]?.turnCount, 1)

    assert.equal(await store.load('../../etc/passwd'), null, '非法 id 必须拒绝')

    await store.delete(session.id)
    assert.deepEqual(await store.list(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆索引：删除会话时同步删除它的条目，其余会话不受影响', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-memory-'))
  try {
    const embedder = new MockEmbedder(64)
    const index = await MemoryIndex.open(dir, embedder)
    await index.add([
      makeEntry('m1', 's1', '用户：我的项目叫 Aurora\n助理：记下了'),
      makeEntry('m2', 's1', '用户：向量模型用的是 v4\n助理：明白'),
      makeEntry('m3', 's2', '用户：另一个会话的内容\n助理：好的'),
    ])
    assert.equal(index.size, 3)

    const removed = await index.removeBySession('s1')
    assert.equal(removed, 2)
    assert.equal(index.size, 1)
    assert.equal(index.all()[0]?.sessionId, 's2')

    // 删除后重开，磁盘上也不再有这两个条目
    const reopened = await MemoryIndex.open(dir, embedder)
    assert.equal(reopened.size, 1)
    // 检索本身不做相似度阈值（阈值在 agent 层），所以这里断言"命中的不是被删条目"
    const hits = await reopened.search('Aurora 项目', 5)
    assert.ok(
      !hits.some((hit) => hit.entry.id === 'm1' || hit.entry.id === 'm2'),
      `被删除的记忆不应再被检索到，实际命中：${hits.map((hit) => hit.entry.id).join(',')}`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆索引：清理孤儿条目（会话文件已删除）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-memory-'))
  try {
    const embedder = new MockEmbedder(64)
    const index = await MemoryIndex.open(dir, embedder)
    await index.add([
      makeEntry('m1', 'alive', '用户：还在的会话\n助理：好'),
      makeEntry('m2', 'gone', '用户：已删除的会话\n助理：好'),
      makeEntry('m3', 'gone', '用户：已删除的会话二\n助理：好'),
    ])

    const removed = await index.pruneOrphans(new Set(['alive']))
    assert.equal(removed, 2)
    assert.equal(index.size, 1)
    assert.equal(index.all()[0]?.sessionId, 'alive')

    // 没有孤儿时再清一次应当是无操作
    assert.equal(await index.pruneOrphans(new Set(['alive'])), 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆索引：写入后可检索，重开进程仍在', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-memory-'))
  try {
    const embedder = new MockEmbedder(64)
    const index = await MemoryIndex.open(dir, embedder)
    await index.add([
      makeEntry('m1', 's1', '用户：我的项目叫 Aurora\n助理：记下了'),
      makeEntry('m2', 's1', '用户：今天天气如何\n助理：不知道'),
    ])
    assert.equal(index.size, 2)

    const hits = await index.search('我的项目 Aurora 叫什么', 2)
    assert.ok(hits.length > 0)
    assert.equal(hits[0]?.entry.id, 'm1', '相关记忆应排在最前')

    // 重新打开（模拟进程重启）后仍能检索，且不会重复入库
    const reopened = await MemoryIndex.open(dir, embedder)
    assert.equal(reopened.size, 2)
    const again = await reopened.search('Aurora 项目', 1)
    assert.equal(again[0]?.entry.id, 'm1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆索引：按会话过滤与排除最近窗口', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-memory-'))
  try {
    const embedder = new MockEmbedder(64)
    const index = await MemoryIndex.open(dir, embedder)
    await index.add([
      makeEntry('m1', 's1', '用户：Aurora 项目的向量模型是 text-embedding-v4'),
      makeEntry('m2', 's2', '用户：Aurora 项目的向量模型是别的'),
    ])

    const onlyS1 = await index.search('Aurora 向量模型', 5, { sessionId: 's1' })
    assert.equal(onlyS1.length, 1)
    assert.equal(onlyS1[0]?.entry.id, 'm1')

    const excluded = await index.search('Aurora 向量模型', 5, { excludeTurnIds: new Set(['t-m1']) })
    assert.equal(excluded.some((hit) => hit.entry.id === 'm1'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('压缩：超预算时把旧消息压成摘要，最近的消息保留原文', async () => {
  const config = parseConfig({ RAG_PROVIDER: 'mock' })
  const long = '这是一段用于把预算撑爆的填充内容。'.repeat(12)

  const session = {
    id: 's-test',
    title: '测试',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    turns: [
      makeTurn('user', `记住：我的代号是青鸟。${long}`),
      makeTurn('assistant', `好的，我记住了。${long}`),
      makeTurn('user', `那 Transformer 的位置编码呢？${long}`),
      makeTurn('assistant', `位置编码用来补充顺序信息。${long}`),
      makeTurn('user', '再问一个'),
      makeTurn('assistant', '请讲'),
    ],
    summary: '',
    summaryUpTo: 0,
    stats: { compressions: 0, promptTokens: 0, completionTokens: 0 },
  }

  const result = await compressSession({
    session,
    chat: new MockChat(),
    budgetTokens: 200,
    recentTurns: 2,
  })

  assert.ok(result.compressedTurns > 0, '应当发生压缩')
  assert.equal(result.summaryUpTo, result.compressedTurns)
  assert.ok(result.summary.length > 0, '应当产出摘要')
  assert.ok(session.turns.length - result.summaryUpTo <= session.turns.length)
  // 最近两条不能被压缩掉
  assert.ok(session.turns.length - result.summaryUpTo >= 2)
  assert.equal(config.provider, 'mock')
})

test('上下文组装：先知识库后记忆，统一编号并带上 kind', () => {
  const context = buildAgentMessages('位置编码是什么？', {
    summary: '之前讨论过 Aurora 项目。',
    memories: [
      {
        entry: makeEntry('m1', 's1', '用户：我的项目叫 Aurora\n助理：记下了'),
        score: 0.8,
      },
    ],
    hits: [makeHit('c1', '位置编码用来表达词序。')],
    recent: [],
  })

  assert.equal(context.items.length, 2)
  assert.equal(context.items[0]?.kind ?? 'document', 'document')
  assert.equal(context.items[1]?.kind, 'memory')

  const system = context.messages[0]?.content ?? ''
  assert.match(system, /【历史对话摘要】/)
  assert.match(system, /\[1\] 知识库 · 文档：位置编码/)
  assert.match(system, /\[2\] 历史对话 · 会话：会话 s1/)
  assert.equal(context.messages.at(-1)?.content, '位置编码是什么？')
})

test('引用告警只在知识库确实相关时出现', async () => {
  const makeAgent = async (denseScore: number): Promise<{ agent: PersonalAgent; root: string }> => {
    const root = await mkdtemp(path.join(tmpdir(), 'ragkb-warn-'))
    const embedder = new MockEmbedder(64)
    const sessions = new SessionStore(path.join(root, 'sessions'))
    const memory = await MemoryIndex.open(path.join(root, 'sessions', '_memory'), embedder)
    const retriever: Retriever = {
      name: 'fake',
      search: async () => {
        const hit = makeHit('c1', '位置编码用来表达词序。')
        return [{ ...hit, scores: { dense: denseScore } }]
      },
    }
    // 一个"不标引用"的模型，用来观察告警是否触发
    const chat: ChatModel = {
      model: 'fake-chat',
      async complete() {
        return { text: '这是一段没有标注引用的回答。', reasoning: '', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' }
      },
      // eslint-disable-next-line require-yield
      async *stream(): AsyncGenerator<ChatStreamEvent, void, void> {
        yield { type: 'usage', usage: { promptTokens: 1, completionTokens: 1 } }
      },
    }
    const agent = new PersonalAgent({
      config: parseConfig({ RAG_PROVIDER: 'mock' }),
      chat,
      retriever,
      embedder,
      sessions,
      memory,
    })
    return { agent, root }
  }

  const irrelevant = await makeAgent(0.2)
  try {
    const result = await irrelevant.agent.ask(undefined, '你好呀')
    assert.ok(
      !result.warnings.some((warning) => warning.includes('缺少依据')),
      `知识库不相关时不该告警，实际：${JSON.stringify(result.warnings)}`,
    )
  } finally {
    await rm(irrelevant.root, { recursive: true, force: true })
  }

  const relevant = await makeAgent(0.9)
  try {
    const result = await relevant.agent.ask(undefined, '位置编码是什么？')
    assert.ok(
      result.warnings.some((warning) => warning.includes('缺少依据')),
      `知识库高度相关却没标引用时应当告警，实际：${JSON.stringify(result.warnings)}`,
    )
  } finally {
    await rm(relevant.root, { recursive: true, force: true })
  }
})

test('多轮助理：压缩之后仍能召回并引用早期对话', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ragkb-agent-'))
  try {
    const config = {
      ...parseConfig({ RAG_PROVIDER: 'mock' }),
      agent: {
        ...parseConfig({ RAG_PROVIDER: 'mock' }).agent,
        memoryBudgetTokens: 120,
        recentTurns: 2,
        memoryTopK: 3,
        memoryMinScore: 0,
        memoryScope: 'session' as const,
      },
    }
    const embedder = new MockEmbedder(64)
    const sessions = new SessionStore(path.join(root, 'sessions'))
    const memory = await MemoryIndex.open(path.join(root, 'sessions', '_memory'), embedder)
    const chat = new MockChat()
    const retriever: Retriever = {
      name: 'fake',
      search: async () => [makeHit('c1', '位置编码用来表达词序。')],
    }
    const agent = new PersonalAgent({ config, chat, retriever, embedder, sessions, memory })

    const long = '这是一段用于把预算撑爆的填充内容。'.repeat(8)
    const first = await agent.ask(undefined, `记住：我的代号是青鸟。${long}`)
    const sessionId = first.sessionId

    await agent.ask(sessionId, `Transformer 的位置编码是什么？${long}`)
    const third = await agent.ask(sessionId, `我的代号是什么？${long}`)
    const fourth = await agent.ask(sessionId, '我的代号是什么？')

    const citedKinds = fourth.references.map((reference) => reference.kind)
    assert.ok(
      citedKinds.includes('memory'),
      `最终回答应当引用历史记忆，实际引用：${JSON.stringify(fourth.references)}`,
    )
    assert.ok(fourth.memory?.summaryUpTo !== undefined && fourth.memory.summaryUpTo > 0, '应当已经压缩过')
    assert.ok(third.sessionId === fourth.sessionId)

    const session = await sessions.load(sessionId)
    assert.ok(session, '会话应当已保存')
    assert.ok(session.summary.length > 0, '会话应当有摘要')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
