/**
 * 前端冒烟测试：在 jsdom 里真正执行 public/app.js。
 *
 * 覆盖多轮场景：会话列表 → 加载会话 → 流式回答 → 引用与记忆两个面板。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { JSDOM } from 'jsdom'

const PUBLIC_DIR = path.resolve(import.meta.dirname, '..', 'public')

const SESSION = {
  id: 's-aaaabbbbccccdddd',
  title: '我的 RAG 项目',
  createdAt: '2026-12-01T13:00:00.000Z',
  updatedAt: '2026-12-01T14:00:00.000Z',
  turns: [],
  summary: '用户在做 RAG 项目，向量模型用 text-embedding-v4。',
  summaryUpTo: 4,
  stats: { compressions: 2, promptTokens: 900, completionTokens: 200 },
}

const TRACE = {
  summary: SESSION.summary,
  summaryUpTo: 4,
  compressedThisTurn: 2,
  retrieved: [
    {
      id: 'm1',
      sessionTitle: '我的 RAG 项目',
      createdAt: '2026-12-01T13:05:00.000Z',
      snippet: '用户：我的项目叫 Aurora，向量模型用 text-embedding-v4。',
      score: 0.82,
    },
  ],
  recentTurns: 2,
  contextTokens: 420,
}

const DOC_ITEM = {
  chunkId: 'c1',
  docId: 'd1',
  docTitle: '词嵌入向量',
  sourcePath: '词嵌入向量-Embedding.md',
  locatorLabel: '§ 文字转化向量',
  snippet: '把文字转成向量，语义相近的向量距离更近。',
  score: 0.78,
  scoreLabel: '向量 78% · 关键词 12.3',
  cited: true,
  kind: 'document',
}

const MEMORY_ITEM = {
  chunkId: 'mem:m1',
  docId: SESSION.id,
  docTitle: '我的 RAG 项目',
  sourcePath: `session:${SESSION.id}`,
  locatorLabel: '12-01 13:05',
  snippet: '用户：我的项目叫 Aurora，向量模型用 text-embedding-v4。',
  score: 0.82,
  scoreLabel: '相似度 82%',
  cited: true,
  kind: 'memory',
}

const ANSWER = '你的项目叫 Aurora[1]，向量模型是 text-embedding-v4[2]。'

const EVENTS = [
  { type: 'session', sessionId: SESSION.id, title: SESSION.title, created: false },
  { type: 'memory', trace: TRACE },
  {
    type: 'skill',
    skill: {
      id: 'retrieval-qa',
      name: '检索与查询',
      reason: '关键词命中：作用',
      matched: ['作用'],
      rewritten: '位置编码在 Transformer 模型中起什么作用？',
      expansions: ['Transformer 中位置编码的功能'],
      intent: '概念解释',
      kb: true,
      rerank: true,
    },
  },
  { type: 'retrieved', retrieved: [DOC_ITEM, MEMORY_ITEM] },
  {
    type: 'tool',
    call: { round: 1, name: 'demo__now', args: {}, ok: true, preview: '2026/12/1 22:49:03', durationMs: 6 },
  },
  {
    type: 'tool',
    call: { round: 2, name: 'write_note', args: { title: '会议纪要' }, ok: true, preview: '已写入 notes/会议纪要.md', durationMs: 12 },
  },
  { type: 'thinking', text: '先看问题，' },
  { type: 'thinking', text: '再决定用哪条资料。' },
  { type: 'confirm', id: 'confirm-1', tool: 'write_note', args: { title: '会议纪要', content: '三点结论' } },
  { type: 'delta', text: '你的项目叫 Aurora[1]，' },
  { type: 'delta', text: '向量模型是 text-embedding-v4[2]。' },
  {
    type: 'final',
    result: {
      question: '我的项目叫什么？',
      answer: ANSWER,
      references: [
        { index: 1, ...DOC_ITEM },
        { index: 2, ...MEMORY_ITEM },
      ],
      retrieved: [DOC_ITEM, MEMORY_ITEM],
      memory: TRACE,
      toolCalls: [
        { round: 1, name: 'demo__now', args: {}, ok: true, preview: '2026/12/1 22:49:03', durationMs: 6 },
        { round: 2, name: 'write_note', args: { title: '会议纪要' }, ok: true, preview: '已写入', durationMs: 12 },
      ],
      warnings: [],
      stats: {
        retriever: 'local-hybrid',
        retrieved: 2,
        cited: 2,
        latencyMs: 1200,
        promptTokens: 800,
        completionTokens: 60,
      },
      sessionId: SESSION.id,
      sessionTitle: SESSION.title,
      createdSession: false,
    },
  },
]

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function sseResponse(events: readonly unknown[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('网页：多轮对话渲染答案、两类引用与记忆面板', async () => {
  const html = await readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
  const appSource = await readFile(path.join(PUBLIC_DIR, 'app.js'), 'utf8')
  const css = await readFile(path.join(PUBLIC_DIR, 'style.css'), 'utf8')

  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:7801/',
  })
  const { window } = dom
  const document = window.document
  // 注入真实样式表：面板切换靠 hidden 属性，没有 CSS 就测不出"两个面板同时显示"
  document.head.insertAdjacentHTML('beforeend', `<style>${css}</style>`)

  const requested: string[] = []
  const bodies: Array<Record<string, unknown>> = []
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    requested.push(url)
    if (typeof init?.body === 'string') {
      try {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>)
      } catch {
        // 非 JSON body（比如确认接口）忽略
      }
    }
    if (url.endsWith('/api/health')) {
      return jsonResponse({
        ok: true,
        provider: 'mock',
        retriever: 'local-hybrid',
        chatModel: 'mock-chat',
        embedModel: 'mock-embedding',
        dim: 256,
        retrievalMode: 'hybrid',
        rerankEnabled: false,
        topK: 3,
        index: { docs: 17, chunks: 87 },
        agent: { memoryScope: 'session', memoryEntries: 3, recentTurns: 6, memoryBudgetTokens: 2400 },
      })
    }
    if (url.endsWith('/api/sessions')) {
      return jsonResponse({ sessions: [{ id: SESSION.id, title: SESSION.title, createdAt: SESSION.createdAt, updatedAt: SESSION.updatedAt, turnCount: 4, hasSummary: true }] })
    }
    if (url.includes('/api/sessions/')) return jsonResponse({ session: SESSION })
    if (url.endsWith('/api/docs')) return jsonResponse({ docs: [] })
    if (url.endsWith('/api/chat/confirm')) return jsonResponse({ ok: true })
    return sseResponse(EVENTS)
  }) as typeof window.fetch

  try {
    window.eval(appSource)
    await delay(120)

    // 顶栏：不再显示模型信息，改为项目仓库链接（新开页面）
    const repoLink = document.querySelector('.brand .repo-link') as HTMLAnchorElement | null
    assert.ok(repoLink, '顶栏应当有仓库链接')
    assert.equal(repoLink?.getAttribute('href'), 'https://github.com/GR07/note')
    assert.equal(repoLink?.getAttribute('target'), '_blank')
    assert.match(repoLink?.getAttribute('rel') ?? '', /noopener/)
    const repoText = repoLink?.textContent ?? ''
    assert.match(repoText, /笔记仓库：/, '链接前应当有「笔记仓库：」标签')
    assert.match(repoText, /https:\/\/github\.com\/GR07\/note/)
    assert.ok(repoLink?.querySelector('svg.repo-icon'), '仓库链接应当带 GitHub 图标')
    assert.equal(document.getElementById('subtitle'), null, '旧的模型信息行应当移除')
    const select = document.getElementById('sessions') as HTMLSelectElement | null
    assert.ok(select, '应当渲染会话选择框')
    assert.equal(select.value, SESSION.id)

    // 有历史摘要时，记忆面板先显示摘要
    assert.match(document.getElementById('memory-summary')?.textContent ?? '', /RAG 项目/)

    const input = document.getElementById('input') as HTMLTextAreaElement | null
    const form = document.getElementById('composer')
    assert.ok(input && form)

    input.value = '我的项目叫什么？'
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
    await delay(220)

    const userBubble = document.querySelector('.msg.user .bubble')
    assert.equal(userBubble?.textContent, '我的项目叫什么？')

    const answer = document.querySelector('.msg.assistant .answer-text')
    assert.ok(answer, '没有渲染答案')
    assert.match(answer.textContent ?? '', /Aurora/)

    // 两个引用角标：一个是文档，一个是记忆
    const chips = document.querySelectorAll('.msg.assistant .answer-text .cite')
    assert.equal(chips.length, 2)
    assert.equal(chips[1]?.className.includes('memory'), true, '记忆引用应当有不同样式')

    // 两条被引用的卡片，其中一条标记为「记忆」
    const citedCards = document.querySelectorAll('#refs-list .card.cited')
    assert.equal(citedCards.length, 2)
    const kindTags = [...document.querySelectorAll('#refs-list .kind-tag')].map((node) => node.textContent)
    assert.ok(kindTags.includes('记忆') && kindTags.includes('文档'))

    // 技能：显示名称、路由原因与改写后的检索问句
    const skillChip = document.querySelector('.msg.assistant .skill-chip') as HTMLElement | null
    assert.ok(skillChip, '应当渲染技能标签')
    assert.match(skillChip.textContent ?? '', /检索与查询/)
    assert.match(skillChip.textContent ?? '', /关键词命中：作用/)
    assert.match(skillChip.textContent ?? '', /检索用：位置编码在 Transformer 模型中起什么作用/)
    assert.match(skillChip.textContent ?? '', /重排/, '技能开了重排时应当标注出来')

    // 思考过程：正文里能看到，并且可以折叠
    const thinkingEl = document.querySelector('.msg.assistant .thinking') as HTMLElement | null
    assert.ok(thinkingEl, '应当渲染思考过程区块')
    assert.equal(thinkingEl.hidden, false, '思考过程应当可见')
    assert.match(thinkingEl.textContent ?? '', /先看问题，再决定用哪条资料/)
    assert.match(document.querySelector('.thinking-summary')?.textContent ?? '', /思考过程 · \d+ 字/)

    // 写操作确认框：显示工具与参数，点"允许"要回传决定
    const confirmBox = document.querySelector('.msg.assistant .confirm-box')
    assert.ok(confirmBox, '应当渲染写操作确认框')
    assert.match(confirmBox.textContent ?? '', /write_note/)
    assert.match(confirmBox.textContent ?? '', /会议纪要/)
    const allowButton = confirmBox.querySelector('.confirm-btn.allow') as HTMLButtonElement | null
    assert.ok(allowButton, '应当有允许按钮')
    allowButton.click()
    await delay(60)
    assert.ok(
      requested.some((url) => url.endsWith('/api/chat/confirm')),
      '点击允许后应当回传确认结果',
    )

    // 确认后换成普通状态行：不能带 .typing（那是闪烁光标，会让人以为还在执行）
    const confirmStatus = document.querySelector('.msg.assistant .confirm-status') as HTMLElement | null
    assert.ok(confirmStatus, '确认后应当出现状态行')
    assert.equal(confirmStatus.className.includes('typing'), false, '状态行不应带闪烁光标')
    assert.equal(document.querySelector('.confirm-box'), null, '确认框应当被状态行替换')

    // 工具调用在答案上方留痕，并区分 MCP 与内置工具
    const toolLines = [...document.querySelectorAll('.msg.assistant .tool-line')].map((node) => node.textContent ?? '')
    assert.ok(toolLines.some((text) => text.includes('MCP · demo · now')), `MCP 工具行缺失：${toolLines.join(' | ')}`)
    assert.ok(toolLines.some((text) => text.includes('内置 · write_note')), `内置工具行缺失：${toolLines.join(' | ')}`)

    const metaText = document.querySelector('.msg.assistant .meta')?.textContent ?? ''
    assert.match(metaText, /工具调用 内置 1 \+ MCP 1 次/)

    // 记忆面板：摘要 + 召回的历史片段
    assert.match(document.getElementById('memory-summary')?.textContent ?? '', /RAG 项目/)
    assert.match(document.getElementById('memory-stats')?.textContent ?? '', /已压缩 4 条/)
    const memoryCards = document.querySelectorAll('#memory-list .memory-card')
    assert.equal(memoryCards.length, 1)
    assert.match(memoryCards[0]?.textContent ?? '', /Aurora/)

    // 召回档位跟随服务端配置，并且提问时真的按这个值发请求
    const topkSelect = document.getElementById('topk') as HTMLSelectElement | null
    assert.ok(topkSelect, '应当有召回档位下拉框')
    assert.equal(topkSelect.value, '3', '下拉框应跟随 /api/health 的 topK')
    const chatBody = bodies.find((body) => typeof body.question === 'string')
    assert.equal(chatBody?.topK, 3, '提问请求应带上配置里的 topK')
    assert.ok(
      chatBody !== undefined && !('rerank' in chatBody),
      '页面不再发送 rerank，交给技能/配置决定',
    )
    assert.equal(document.getElementById('rerank'), null, '顶栏的重排开关应当移除')

    // 两个面板必须真正互斥：hidden 属性要能压住 .panel 的 display:flex
    const refsPanel = document.getElementById('panel-refs') as HTMLElement
    const memoryPanel = document.getElementById('panel-memory') as HTMLElement
    assert.notEqual(
      window.getComputedStyle(refsPanel).display,
      'none',
      '默认应当显示"引用来源"面板',
    )
    assert.equal(
      window.getComputedStyle(memoryPanel).display,
      'none',
      '"对话记忆"面板默认必须真正隐藏（不能被 .panel 的 display 覆盖）',
    )

    const memoryTab = [...document.querySelectorAll('.tab')].find((tab) =>
      (tab.textContent ?? '').includes('对话记忆'),
    ) as HTMLButtonElement | undefined
    assert.ok(memoryTab, '应当有"对话记忆"标签')
    memoryTab.click()
    await delay(30)

    assert.equal(window.getComputedStyle(refsPanel).display, 'none', '切到记忆后引用面板应隐藏')
    assert.notEqual(window.getComputedStyle(memoryPanel).display, 'none', '记忆面板应当显示')
  } finally {
    window.close()
  }
})

test('网页：工具结果到达后，"正在执行"状态行会被撤掉', async () => {
  const html = await readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
  const appSource = await readFile(path.join(PUBLIC_DIR, 'app.js'), 'utf8')

  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:7801/',
  })
  const { window } = dom
  const document = window.document

  const encoder = new TextEncoder()
  const pipe: { push?: (event: unknown) => void; close?: () => void } = {}
  const stream = new ReadableStream<Uint8Array>({
    start(next) {
      pipe.push = (event) => next.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
      pipe.close = () => next.close()
    },
  })

  window.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/api/health')) {
      return jsonResponse({
        ok: true,
        provider: 'mock',
        retriever: 'local-hybrid',
        chatModel: 'mock-chat',
        embedModel: 'mock-embedding',
        dim: 256,
        retrievalMode: 'hybrid',
        rerankEnabled: false,
        topK: 6,
        index: { docs: 17, chunks: 87 },
        agent: { memoryScope: 'session', memoryEntries: 0, recentTurns: 6, memoryBudgetTokens: 2400 },
      })
    }
    if (url.endsWith('/api/sessions')) {
      return jsonResponse({ sessions: [{ id: SESSION.id, title: SESSION.title, createdAt: SESSION.createdAt, updatedAt: SESSION.updatedAt, turnCount: 0, hasSummary: false }] })
    }
    if (url.includes('/api/sessions/')) return jsonResponse({ session: SESSION })
    if (url.endsWith('/api/docs')) return jsonResponse({ docs: [] })
    if (url.endsWith('/api/chat/confirm')) return jsonResponse({ ok: true })
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }) as typeof window.fetch

  const send = (event: unknown): void => {
    pipe.push?.(event)
  }

  try {
    window.eval(appSource)
    await delay(120)

    const input = document.getElementById('input') as HTMLTextAreaElement | null
    const form = document.getElementById('composer')
    assert.ok(input && form)
    input.value = '把结论记成笔记'
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))

    send({ type: 'session', sessionId: SESSION.id, title: SESSION.title, created: false })
    send({ type: 'memory', trace: TRACE })
    send({ type: 'retrieved', retrieved: [] })
    send({ type: 'confirm', id: 'confirm-1', tool: 'write_note', args: { title: '测试' } })
    await delay(80)

    const allow = document.querySelector('.confirm-btn.allow') as HTMLButtonElement | null
    assert.ok(allow, '应当渲染允许按钮')
    allow.click()
    await delay(80)

    const status = document.querySelector('.msg.assistant .confirm-status') as HTMLElement | null
    assert.ok(status, '点击后应立即出现状态行')
    assert.equal(status.className.includes('typing'), false, '状态行不能带闪烁光标')

    send({
      type: 'tool',
      call: { round: 1, name: 'write_note', args: { title: '测试' }, ok: true, preview: '已写入 notes/测试.md', durationMs: 8 },
    })
    await delay(80)

    assert.equal(document.querySelector('.confirm-status'), null, '工具结果到达后状态行应被移除')
    assert.ok(document.querySelector('.tool-line'), '应当出现工具结果行')
  } finally {
    pipe.close?.()
    window.close()
  }
})

test('网页：服务不可用时顶栏给出提示而不是白屏', async () => {
  const html = await readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
  const appSource = await readFile(path.join(PUBLIC_DIR, 'app.js'), 'utf8')

  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:7801/',
  })
  const { window } = dom

  window.fetch = (async () => new Response('boom', { status: 500 })) as typeof window.fetch

  try {
    window.eval(appSource)
    await delay(80)
    const status = window.document.getElementById('status') as HTMLElement | null
    assert.match(status?.textContent ?? '', /服务未就绪/)
    assert.equal(status?.hidden, false, '服务异常时错误提示应当可见')
  } finally {
    window.close()
  }
})

test('网页：新会话的示例问题给出联网搜索入口', async () => {
  const html = await readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
  const appSource = await readFile(path.join(PUBLIC_DIR, 'app.js'), 'utf8')

  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:7801/',
  })
  const { window } = dom
  const document = window.document

  const emptySession = {
    ...SESSION,
    id: 's-empty000000000000',
    title: '新对话',
    turns: [],
    summary: '',
    summaryUpTo: 0,
    stats: { compressions: 0, promptTokens: 0, completionTokens: 0 },
  }

  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.endsWith('/api/health')) {
      return jsonResponse({
        ok: true,
        provider: 'mock',
        retriever: 'local-hybrid',
        chatModel: 'mock-chat',
        embedModel: 'mock-embedding',
        dim: 256,
        retrievalMode: 'hybrid',
        rerankEnabled: false,
        topK: 3,
        index: { docs: 17, chunks: 87 },
        agent: { memoryScope: 'session', memoryEntries: 0, recentTurns: 6, memoryBudgetTokens: 2400 },
      })
    }
    if (url.endsWith('/api/sessions')) {
      return method === 'POST' ? jsonResponse({ session: emptySession }) : jsonResponse({ sessions: [] })
    }
    if (url.includes('/api/sessions/')) return jsonResponse({ session: emptySession })
    if (url.endsWith('/api/docs')) return jsonResponse({ docs: [] })
    return jsonResponse({})
  }) as typeof window.fetch

  try {
    window.eval(appSource)
    await delay(150)

    const exampleTexts = [...document.querySelectorAll('.welcome .example')].map((node) => node.textContent ?? '')
    assert.ok(
      exampleTexts.includes('最近有什么 AI 新闻？'),
      `示例问题里应当有联网搜索入口，实际：${exampleTexts.join(' | ')}`,
    )
    assert.ok(
      !exampleTexts.some((text) => text.includes('向量模型')),
      '旧的示例问题应当被替换',
    )
  } finally {
    window.close()
  }
})
