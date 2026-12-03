/**
 * 前端逻辑：纯原生 JS，没有构建步骤。
 *
 * 与单轮问答版本的区别：
 * - 会话存在服务端，刷新页面后用 sessionId 把历史拉回来；
 * - 每次回答除了引用，还带一份"记忆追踪"（摘要 / 压缩条数 / 召回的历史片段）；
 * - 引用卡片区分「知识库」与「历史对话」两类来源。
 */

const $ = (id) => document.getElementById(id)

const messagesEl = $('messages')
const composerEl = $('composer')
const inputEl = $('input')
const sendEl = $('send')
const sessionsEl = $('sessions')
const newSessionEl = $('new-session')
const deleteSessionEl = $('delete-session')
const statusEl = $('status')
const topkEl = $('topk')
const docsBtn = $('docs-btn')
const docsDialog = $('docs-dialog')
const docsListEl = $('docs-list')
const docsClose = $('docs-close')
const examplesEl = $('examples')
const refsCountEl = $('refs-count')
const refsListEl = $('refs-list')
const memoryStatsEl = $('memory-stats')
const memorySummaryEl = $('memory-summary')
const memoryListEl = $('memory-list')
const panelRefs = $('panel-refs')
const panelMemory = $('panel-memory')

const EXAMPLES = [
  '最近有什么 AI 新闻？',
  '位置编码为什么是必要的？',
  'KV Cache 为什么不缓存 Q？',
  '残差连接解决了什么问题？',
]

const state = { sessionId: null, busy: false, sessions: [] }
let docsCache = null

/* ---------------- 基础工具 ---------------- */

async function requestJson (url, options) {
  const response = await fetch(url, options)
  const text = await response.text()
  let payload
  try {
    payload = text.length > 0 ? JSON.parse(text) : {}
  } catch (error) {
    throw new Error(`服务返回了非 JSON 内容（HTTP ${response.status}）`)
  }
  if (!response.ok) {
    throw new Error(payload && payload.error ? payload.error : `请求失败（HTTP ${response.status}）`)
  }
  return payload
}

function el (tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function scrollToBottom (force = true) {
  if (!force) {
    const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight
    if (distance > 120) return
  }
  messagesEl.scrollTop = messagesEl.scrollHeight
}

/* ---------------- 启动 ---------------- */

async function init () {
  for (const question of EXAMPLES) {
    const button = el('button', 'example', question)
    button.type = 'button'
    button.addEventListener('click', () => {
      inputEl.value = question
      send()
    })
    examplesEl.appendChild(button)
  }

  try {
    const health = await requestJson('/api/health')
    // 顶栏不再显示模型/文档信息，只在服务异常时给出提示
    statusEl.hidden = true
    // 召回条数跟随服务端配置（RAG_TOP_K）；下拉里没有这个值时补一个，避免被悄悄改回默认
    if (typeof health.topK === 'number' && health.topK > 0) {
      const value = String(health.topK)
      if (![...topkEl.options].some((option) => option.value === value)) {
        const option = el('option', null, value)
        option.value = value
        topkEl.appendChild(option)
      }
      topkEl.value = value
    }
  } catch (error) {
    statusEl.textContent = `服务未就绪：${error.message}`
    statusEl.hidden = false
  }

  try {
    await refreshSessions()
  } catch (error) {
    // 会话接口异常不应该让整页白屏：仍可以用临时会话提问
    console.error('会话列表加载失败', error)
  }
}

/* ---------------- 会话 ---------------- */

async function refreshSessions (preferredId) {
  const payload = await requestJson('/api/sessions')
  state.sessions = payload.sessions || []

  sessionsEl.textContent = ''
  for (const session of state.sessions) {
    const option = el('option', null, `${session.title}（${session.turnCount}）`)
    option.value = session.id
    sessionsEl.appendChild(option)
  }

  if (state.sessions.length === 0) {
    const created = await requestJson('/api/sessions', { method: 'POST' })
    state.sessions = [{ id: created.session.id, title: created.session.title, turnCount: 0 }]
    const option = el('option', null, `${created.session.title}（0）`)
    option.value = created.session.id
    sessionsEl.appendChild(option)
  }

  const target = preferredId ?? state.sessionId ?? state.sessions[0]?.id
  if (target) {
    sessionsEl.value = target
    if (target !== state.sessionId) await loadSession(target)
    else state.sessionId = target
  }
}

async function loadSession (id) {
  state.sessionId = id
  const { session } = await requestJson(`/api/sessions/${encodeURIComponent(id)}`)
  renderHistory(session)
  renderMemoryFromSession(session)
  renderReferences([], [])
}

async function createSession () {
  const created = await requestJson('/api/sessions', { method: 'POST' })
  state.sessionId = created.session.id
  await refreshSessions(created.session.id)
  renderWelcome()
  renderMemoryFromSession(created.session)
  renderReferences([], [])
  inputEl.focus()
}

async function deleteCurrentSession () {
  if (!state.sessionId) return
  if (!window.confirm('删除当前会话？会话消息与它的记忆条目都会被删除，不可恢复。')) return
  await requestJson(`/api/sessions/${encodeURIComponent(state.sessionId)}`, { method: 'DELETE' })
  state.sessionId = null
  await refreshSessions()
}

/* ---------------- 消息渲染 ---------------- */

function renderWelcome () {
  messagesEl.textContent = ''
  const welcome = el('div', 'welcome')
  welcome.id = 'welcome'
  welcome.appendChild(el('h2', null, '聊点什么'))
  welcome.appendChild(
    el('p', null, '我会查知识库回答专业问题，也可以记录自己平时整理的前端知识点。'),
  )
  const examples = el('div', 'examples')
  for (const question of EXAMPLES) {
    const button = el('button', 'example', question)
    button.type = 'button'
    button.addEventListener('click', () => {
      inputEl.value = question
      send()
    })
    examples.appendChild(button)
  }
  welcome.appendChild(examples)
  messagesEl.appendChild(welcome)
}

function renderHistory (session) {
  messagesEl.textContent = ''
  const turns = session.turns || []
  if (turns.length === 0) {
    renderWelcome()
    return
  }

  if (session.summaryUpTo > 0) {
    const note = el(
      'div',
      'history-note',
      `更早的 ${session.summaryUpTo} 条消息已压缩成摘要（见右侧「对话记忆」），需要时我会检索它们。`,
    )
    messagesEl.appendChild(note)
  }

  const visible = turns.slice(Math.max(0, turns.length - 12))
  for (const turn of visible) {
    if (turn.role === 'user') {
      const wrap = el('div', 'msg user')
      wrap.appendChild(el('div', 'bubble', turn.content))
      messagesEl.appendChild(wrap)
      continue
    }
    const wrap = el('div', 'msg assistant')
    const bubble = el('div', 'bubble')
    const answer = el('div', 'answer-text')
    // 历史消息里的编号在重启后已无法定位到具体片段，只做静态展示
    for (const part of turn.content.split(/(\[\d+\])/g)) {
      const match = /^\[(\d+)\]$/.exec(part)
      if (match) {
        answer.appendChild(el('span', 'cite-static', match[1]))
      } else if (part) {
        answer.appendChild(document.createTextNode(part))
      }
    }
    bubble.appendChild(answer)
    wrap.appendChild(bubble)
    messagesEl.appendChild(wrap)
  }
  scrollToBottom()
}

function addUserMessage (question) {
  const wrap = el('div', 'msg user')
  wrap.appendChild(el('div', 'bubble', question))
  messagesEl.appendChild(wrap)
  scrollToBottom()
}

function addAssistantMessage () {
  const wrap = el('div', 'msg assistant')
  const bubble = el('div', 'bubble')

  // 命中的技能：显示名称、路由原因、改写后的检索问句
  const skillEl = el('div', 'skill-chip')
  skillEl.hidden = true
  bubble.appendChild(skillEl)

  const status = el('div', 'typing', '思考中')
  bubble.appendChild(status)

  // 思考过程：默认展开，答案开始输出时自动折叠，随时可以点开
  const thinkingEl = el('details', 'thinking')
  thinkingEl.hidden = true
  const thinkingSummary = el('summary', 'thinking-summary', '💭 思考过程')
  const thinkingBody = el('div', 'thinking-body')
  thinkingEl.append(thinkingSummary, thinkingBody)
  bubble.appendChild(thinkingEl)

  const answer = el('div', 'answer-text')
  answer.hidden = true
  bubble.appendChild(answer)

  wrap.appendChild(bubble)
  messagesEl.appendChild(wrap)
  scrollToBottom()

  let text = ''
  let thinkingText = ''
  let frame = 0
  let references = []
  let toolLog = null
  /** 写操作确认后的临时状态行，工具结果出来就撤掉 */
  let confirmStatus = null

  const clearConfirmStatus = () => {
    if (confirmStatus !== null && confirmStatus.isConnected) confirmStatus.remove()
    confirmStatus = null
  }

  const paint = () => {
    if (status.isConnected) status.remove()
    answer.hidden = false
    answer.textContent = ''

    const pattern = /(\[\d+\])/g
    let lastIndex = 0
    let match
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > lastIndex) {
        answer.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
      }
      const number = Number(match[1].slice(1, -1))
      const reference = references.find((item) => item.index === number)
      if (reference) {
        const chip = el('button', `cite ${reference.kind === 'memory' ? 'memory' : ''}`, String(number))
        chip.type = 'button'
        chip.title = reference.kind === 'memory' ? '来自历史对话' : '来自知识库'
        chip.addEventListener('click', () => focusReference(number))
        answer.appendChild(chip)
      } else {
        answer.appendChild(el('span', 'cite-static', String(number)))
      }
      lastIndex = pattern.lastIndex
    }
    if (lastIndex < text.length) {
      answer.appendChild(document.createTextNode(text.slice(lastIndex)))
    }
    scrollToBottom(false)
  }

  const schedule = () => {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => {
      frame = 0
      paint()
    })
  }

  return {
    skill (info) {
      skillEl.hidden = false
      skillEl.textContent = ''
      skillEl.appendChild(el('span', 'skill-name', `🧩 技能：${info.name}`))
      if (info.reason) skillEl.appendChild(el('span', 'skill-reason', info.reason))
      if (info.rewritten) skillEl.appendChild(el('span', 'skill-query', `检索用：${info.rewritten}`))
      if (Array.isArray(info.expansions) && info.expansions.length > 0) {
        skillEl.appendChild(el('span', 'skill-query', `扩展 ${info.expansions.length} 条`))
      }
      if (info.rerank === true) skillEl.appendChild(el('span', 'skill-query', '重排 ✓'))
    },
    append (delta) {
      text += delta
      // 答案开始输出时把思考过程收起来，避免占屏；用户随时可以点开
      if (!thinkingEl.hidden && thinkingEl.open) thinkingEl.open = false
      if (status.isConnected) status.remove()
      schedule()
    },
    thinking (delta) {
      if (thinkingEl.hidden) {
        thinkingEl.hidden = false
        thinkingEl.open = true
      }
      thinkingText += delta
      thinkingBody.textContent = thinkingText
      thinkingSummary.textContent = `💭 思考过程 · ${thinkingText.length} 字`
      scrollToBottom(false)
    },
    confirm (request) {
      const box = el('div', 'confirm-box')
      box.appendChild(el('div', 'confirm-title', `要执行写操作：${request.tool}`))
      const argsText = JSON.stringify(request.args, null, 2)
      box.appendChild(el('pre', 'confirm-args', argsText.length > 500 ? `${argsText.slice(0, 500)}…` : argsText))

      const actions = el('div', 'confirm-actions')
      const allow = el('button', 'confirm-btn allow', '允许')
      allow.type = 'button'
      const deny = el('button', 'confirm-btn deny', '拒绝')
      deny.type = 'button'
      actions.append(allow, deny)
      box.appendChild(actions)

      const decide = async (approved) => {
        allow.disabled = true
        deny.disabled = true
        // 先显示状态再发请求：tool 事件可能比确认接口先回来，晚设置就会残留
        confirmStatus = el('div', 'confirm-status', approved ? '已允许，正在执行…' : '已拒绝，继续生成…')
        box.replaceWith(confirmStatus)
        try {
          await fetch('/api/chat/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: request.id, approved }),
          })
        } catch (error) {
          confirmStatus.classList.add('failed')
          confirmStatus.textContent = `确认失败：${error.message}`
        }
      }
      allow.addEventListener('click', () => decide(true))
      deny.addEventListener('click', () => decide(false))

      bubble.insertBefore(box, answer)
      scrollToBottom(false)
    },
    tool (call) {
      // 工具真正执行完了：撤掉"正在执行…"的临时状态
      clearConfirmStatus()
      if (!toolLog) {
        toolLog = el('div', 'tool-log')
        bubble.insertBefore(toolLog, answer)
      }
      const [server, toolName] = call.name.includes('__') ? call.name.split('__') : ['', call.name]
      // 带 `服务器__工具` 的是 MCP，其它是宿主内置工具
      const label = server ? `MCP · ${server} · ${toolName}` : `内置 · ${call.name}`
      const args = JSON.stringify(call.args ?? {})
      const line = el(
        'div',
        `tool-line${call.ok ? '' : ' failed'}`,
        `🔧 ${label}(${args.length > 60 ? `${args.slice(0, 60)}…` : args}) · ${call.durationMs}ms`,
      )
      toolLog.appendChild(line)
    },
    finalize (result) {
      clearConfirmStatus()
      text = result.answer
      references = result.references || []
      // 非流式路径（比如用了工具）不会逐字推思考过程，这里补渲染完整内容
      if (thinkingText.length === 0 && typeof result.thinking === 'string' && result.thinking.length > 0) {
        thinkingEl.hidden = false
        thinkingEl.open = false
        thinkingText = result.thinking
        thinkingBody.textContent = thinkingText
        thinkingSummary.textContent = `💭 思考过程 · ${thinkingText.length} 字`
      }
      paint()
      bubble.appendChild(buildMeta(result))
      scrollToBottom(false)
    },
    fail (message) {
      if (status.isConnected) {
        status.textContent = `出错了：${message}`
        return
      }
      bubble.appendChild(el('div', 'typing', `出错了：${message}`))
    },
  }
}

function buildMeta (result) {
  const meta = el('div', 'meta')
  const stats = result.stats || {}
  const memory = result.memory

  const items = [
    `引用 ${stats.cited ?? 0} / 上下文 ${stats.retrieved ?? 0}`,
    `耗时 ${((stats.latencyMs ?? 0) / 1000).toFixed(1)}s`,
  ]
  if (memory) {
    items.push(`召回记忆 ${memory.retrieved.length} 条`)
    if (memory.compressedThisTurn > 0) items.push(`本轮压缩 ${memory.compressedThisTurn} 条`)
    items.push(`历史 token≈${memory.contextTokens}`)
  }
  if (result.note) {
    items.push(result.note.ok ? `笔记「${result.note.term}」已保存` : `笔记「${result.note.term}」未保存`)
  }
  if (result.toolCalls && result.toolCalls.length > 0) {
    const mcpCount = result.toolCalls.filter((call) => call.name.includes('__')).length
    const hostCount = result.toolCalls.length - mcpCount
    const parts = []
    if (hostCount > 0) parts.push(`内置 ${hostCount}`)
    if (mcpCount > 0) parts.push(`MCP ${mcpCount}`)
    items.push(`工具调用 ${parts.join(' + ')} 次`)
  }
  if (stats.promptTokens || stats.completionTokens) {
    items.push(`token ${stats.promptTokens ?? 0} + ${stats.completionTokens ?? 0}`)
  }

  for (const item of items) meta.appendChild(el('span', null, item))
  for (const warning of result.warnings || []) meta.appendChild(el('span', 'warn', `⚠ ${warning}`))
  return meta
}

/* ---------------- 引用面板 ---------------- */

function buildReferenceCard (options) {
  const card = el('article', `card ref-card${options.cited ? ' cited' : ''}`)
  if (options.cited) card.dataset.refIndex = String(options.index)

  const head = el('div', 'ref-head')
  const badge = el('span', `badge ${options.kind === 'memory' ? 'memory' : ''}`, options.cited ? String(options.index) : '·')
  const titleWrap = el('div', 'ref-title-wrap')
  const title = el('div', 'ref-title', options.docTitle)
  title.title = options.sourcePath
  const sub = el('div', 'ref-sub', options.sub)
  titleWrap.append(title, sub)
  head.append(badge, titleWrap)

  const kindTag = el('span', `kind-tag ${options.kind === 'memory' ? 'memory' : ''}`, options.kind === 'memory' ? '记忆' : '文档')

  const snippet = el('p', 'ref-snippet', options.snippet)
  const toggle = el('button', 'ref-toggle', '展开原文')
  toggle.type = 'button'
  toggle.addEventListener('click', () => {
    const open = snippet.classList.toggle('open')
    toggle.textContent = open ? '收起' : '展开原文'
  })

  card.append(head, kindTag, snippet, toggle)
  return card
}

function renderReferences (retrieved, references) {
  refsListEl.textContent = ''
  const cited = references || []
  const list = retrieved || []

  refsCountEl.textContent = `${cited.length} 条引用 / 召回 ${list.length} 段`
  if (cited.length === 0 && list.length === 0) {
    refsListEl.appendChild(el('p', 'empty', '还没有检索结果。'))
    return
  }

  for (const reference of cited) {
    refsListEl.appendChild(
      buildReferenceCard({
        cited: true,
        index: reference.index,
        kind: reference.kind,
        docTitle: reference.docTitle,
        sourcePath: reference.sourcePath,
        sub: `${reference.locatorLabel} · ${reference.scoreLabel}`,
        snippet: reference.snippet,
      }),
    )
  }

  const uncited = list.filter((item) => !item.cited)
  if (uncited.length > 0) {
    refsListEl.appendChild(el('div', 'divider', `其他召回（${uncited.length} 段，未被引用）`))
    for (const item of uncited) {
      refsListEl.appendChild(
        buildReferenceCard({
          cited: false,
          index: 0,
          kind: item.kind,
          docTitle: item.docTitle,
          sourcePath: item.sourcePath,
          sub: `${item.locatorLabel} · ${item.scoreLabel}`,
          snippet: item.snippet,
        }),
      )
    }
  }
}

function focusReference (number) {
  const card = refsListEl.querySelector(`[data-ref-index="${number}"]`)
  if (!card) return
  switchTab('refs')
  card.scrollIntoView({ behavior: 'smooth', block: 'center' })
  card.classList.add('flash')
  window.setTimeout(() => card.classList.remove('flash'), 1200)
}

/* ---------------- 记忆面板 ---------------- */

function renderMemoryFromSession (session) {
  const hasSummary = session.summary && session.summary.length > 0
  memorySummaryEl.textContent = ''
  memorySummaryEl.appendChild(el('div', 'card-title', '历史摘要'))
  memorySummaryEl.appendChild(
    el('p', hasSummary ? 'card-body' : 'card-body muted', hasSummary ? session.summary : '对话变长后，我会把旧内容压缩成摘要放在这里。'),
  )

  memoryStatsEl.textContent = hasSummary
    ? `已压缩 ${session.summaryUpTo} 条 · 压缩 ${session.stats?.compressions ?? 0} 次`
    : '还没有压缩过'
  memoryListEl.textContent = ''
}

function renderMemoryTrace (trace) {
  memorySummaryEl.textContent = ''
  memorySummaryEl.appendChild(el('div', 'card-title', '历史摘要'))
  memorySummaryEl.appendChild(
    el(
      'p',
      trace.summary.length > 0 ? 'card-body' : 'card-body muted',
      trace.summary.length > 0 ? trace.summary : '还没有压缩过——对话再长一点才会触发摘要。',
    ),
  )

  const parts = [`已压缩 ${trace.summaryUpTo} 条`, `最近保留 ${trace.recentTurns} 条`, `历史 token≈${trace.contextTokens}`]
  if (trace.compressedThisTurn > 0) parts.push(`本轮新增压缩 ${trace.compressedThisTurn} 条`)
  memoryStatsEl.textContent = parts.join(' · ')

  memoryListEl.textContent = ''
  if (trace.retrieved.length === 0) {
    memoryListEl.appendChild(el('p', 'empty', '这一轮没有检索历史记忆（可能问题不涉及旧内容）。'))
    return
  }

  memoryListEl.appendChild(el('div', 'divider', `本轮检索到的历史（${trace.retrieved.length} 条）`))
  for (const item of trace.retrieved) {
    const card = el('article', 'card memory-card')
    const head = el('div', 'ref-head')
    head.append(el('span', 'badge memory', '🕘'))
    const wrap = el('div', 'ref-title-wrap')
    wrap.append(el('div', 'ref-title', item.sessionTitle), el('div', 'ref-sub', `${item.createdAt.slice(0, 16).replace('T', ' ')} · 相似度 ${(item.score * 100).toFixed(0)}%`))
    head.appendChild(wrap)
    card.append(head, el('p', 'ref-snippet', item.snippet))
    memoryListEl.appendChild(card)
  }
}

/* ---------------- 标签页 ---------------- */

function switchTab (name) {
  for (const tab of document.querySelectorAll('.tab')) {
    tab.classList.toggle('active', tab.dataset.tab === name)
  }
  panelRefs.hidden = name !== 'refs'
  panelMemory.hidden = name !== 'memory'
}

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab))
}

/* ---------------- 对话流 ---------------- */

async function send () {
  if (state.busy) return
  const question = inputEl.value.trim()
  if (question.length === 0) return

  const welcome = document.getElementById('welcome')
  if (welcome) welcome.remove()

  inputEl.value = ''
  addUserMessage(question)
  const assistant = addAssistantMessage()

  state.busy = true
  sendEl.disabled = true
  refsListEl.textContent = ''

  try {
    await streamChat(
      {
        sessionId: state.sessionId,
        question,
        topK: Number(topkEl.value),
      },
      (event) => {
        if (event.type === 'session') {
          state.sessionId = event.sessionId
        } else if (event.type === 'memory') {
          renderMemoryTrace(event.trace)
        } else if (event.type === 'retrieved') {
          renderReferences(event.retrieved, [])
        } else if (event.type === 'tool') {
          assistant.tool(event.call)
        } else if (event.type === 'thinking') {
          assistant.thinking(event.text)
        } else if (event.type === 'skill') {
          assistant.skill(event.skill)
        } else if (event.type === 'confirm') {
          assistant.confirm(event)
        } else if (event.type === 'delta') {
          assistant.append(event.text)
        } else if (event.type === 'final') {
          assistant.finalize(event.result)
          renderReferences(event.result.retrieved, event.result.references)
          if (event.result.memory) renderMemoryTrace(event.result.memory)
          refreshSessions(event.result.sessionId).catch(() => { })
        } else if (event.type === 'error') {
          assistant.fail(event.message)
        }
      },
    )
  } catch (error) {
    assistant.fail(error.message)
  } finally {
    state.busy = false
    sendEl.disabled = false
    inputEl.focus()
  }
}

async function streamChat (body, onEvent) {
  const response = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  if (!response.ok || !response.body) {
    const text = await response.text()
    let message = `请求失败（HTTP ${response.status}）`
    try {
      const payload = JSON.parse(text)
      if (payload && payload.error) message = payload.error
    } catch (error) {
      if (text.length > 0) message = text.slice(0, 300)
    }
    throw new Error(message)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  for (; ;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      const chunk = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue
        try {
          onEvent(JSON.parse(line.slice(6)))
        } catch (error) {
          console.warn('无法解析事件', line, error)
        }
      }
      boundary = buffer.indexOf('\n\n')
    }
  }
}

/* ---------------- 文档弹窗 ---------------- */

async function openDocs () {
  docsListEl.textContent = ''
  docsListEl.appendChild(el('p', 'empty', '加载中…'))
  docsDialog.showModal()

  try {
    if (!docsCache) docsCache = await requestJson('/api/docs')
    docsListEl.textContent = ''

    if (!docsCache.docs || docsCache.docs.length === 0) {
      docsListEl.appendChild(el('p', 'empty', '本地索引为空。执行 npm run ingest 之后再来看看。'))
      return
    }

    for (const doc of docsCache.docs) {
      const row = el('div', 'doc-row')
      const left = el('div')
      left.append(el('div', 'doc-name', doc.docTitle), el('div', 'doc-path', doc.sourcePath))
      if (doc.warnings && doc.warnings.length > 0) {
        left.appendChild(el('div', 'doc-warning', doc.warnings.join('；')))
      }
      row.append(left, el('div', 'doc-chunks', `${doc.chunkCount} 段`))
      docsListEl.appendChild(row)
    }
  } catch (error) {
    docsListEl.textContent = ''
    docsListEl.appendChild(el('p', 'empty', `加载失败：${error.message}`))
  }
}

/* ---------------- 事件绑定 ---------------- */

composerEl.addEventListener('submit', (event) => {
  event.preventDefault()
  send()
})

inputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    send()
  }
})

sessionsEl.addEventListener('change', () => {
  loadSession(sessionsEl.value).catch((error) => console.error(error))
})
newSessionEl.addEventListener('click', () => {
  createSession().catch((error) => console.error(error))
})
deleteSessionEl.addEventListener('click', () => {
  deleteCurrentSession().catch((error) => console.error(error))
})
docsBtn.addEventListener('click', openDocs)
docsClose.addEventListener('click', () => docsDialog.close())
docsDialog.addEventListener('click', (event) => {
  if (event.target === docsDialog) docsDialog.close()
})

init()
