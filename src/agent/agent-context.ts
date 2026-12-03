/**
 * 上下文组装：把"历史摘要 + 按需召回的记忆 + 知识库资料 + 最近对话"拼成一次请求。
 *
 * 关键设计：**两类来源共用一套编号**。知识库片段与历史对话片段都编号为 [n]，
 * 由 `kind` 区分。这样模型只需要学一种引用格式，引用解析/校验/重编号的代码
 * 也完全复用，不会因为多了一种来源就要写第二套规则。
 */

import type { ChatMessage } from '../llm/chat.ts'
import type { Chunk, Hit } from '../types.ts'
import type { ChatTurn, MemoryHit } from '../memory/types.ts'
import { formatTime } from '../memory/memory-index.ts'
import { truncate } from '../util/text.ts'

export const AGENT_SYSTEM_PROMPT = `你是用户的个人助理。你可以使用两类信息：

1. 【知识库资料】：用户上传到知识库的文档片段，内容是权威事实；
2. 【历史对话】：你们之前聊过的内容，用来保持连贯、复用用户给过的信息和偏好。

必须遵守：
1. 每个用到的信息后面标注编号 [n]，编号必须来自下面的资料列表，不要编造。
2. 引用知识库资料时正常陈述；引用历史对话时要说"你之前提到过""我们之前确认过"，不要伪装成资料事实。
3. 历史对话可能过时或与当前问题无关，不要强行套用；有冲突时以知识库资料为准。
4. 资料里没有答案就直说「根据现有资料无法回答」，并指出缺什么；这种情况下不要标注编号。
5. 你只看到检索到的少数片段，不要对知识库整体下结论（不要写「所有文档」「全部文档」）。
6. 用中文回答，先结论后依据，简洁，不要整段复述原文。`

export interface AgentContextOptions {
  /** 已压缩的滚动摘要 */
  summary: string
  /** 按需召回的历史记忆 */
  memories: readonly MemoryHit[]
  /** 知识库召回 */
  hits: readonly Hit[]
  /** 最近对话（不含当前问题） */
  recent: readonly ChatTurn[]
  /** 可用工具来源：MCP 服务器与宿主内置工具 */
  toolSources?: ReadonlyArray<{ name: string; kind: 'mcp' | 'host'; tools: readonly string[] }>
  /** 本次命中的技能：名称 + 正文（注入系统提示词） */
  skill?: { name: string; body: string }
  /** 额外的硬性约束（例如"搜索工具不可用时不要编造"） */
  constraints?: readonly string[]
  maxCharsPerDoc?: number
  maxCharsPerMemory?: number
  maxDocumentChars?: number
  maxMemoryChars?: number
}

export interface AgentContextResult {
  messages: ChatMessage[]
  /** 编号顺序：先知识库资料，后历史对话；编号 = 下标 + 1 */
  items: Hit[]
  warnings: string[]
}

/** 把一条记忆包装成 Hit，好和知识库片段共用引用流程。 */
export function memoryToHit(hit: MemoryHit): Hit {
  const { entry } = hit
  const chunk: Chunk = {
    chunkId: `mem:${entry.id}`,
    docId: entry.sessionId,
    docTitle: entry.sessionTitle,
    sourcePath: `session:${entry.sessionId}`,
    index: 0,
    text: entry.text,
    embedText: entry.text,
    contentHash: entry.id,
    locator: {},
    locatorLabel: formatTime(entry.createdAt),
    charCount: entry.text.length,
  }
  return { chunk, score: hit.score, scores: { dense: hit.score }, kind: 'memory' }
}

/**
 * 组装一次请求的消息。
 *
 * @param question 当前问题
 * @param options 摘要、记忆、知识库片段与最近对话
 * @returns 消息列表、按编号排列的条目与告警
 */
export function buildAgentMessages(question: string, options: AgentContextOptions): AgentContextResult {
  const maxCharsPerDoc = options.maxCharsPerDoc ?? 1500
  const maxCharsPerMemory = options.maxCharsPerMemory ?? 700
  const maxDocumentChars = options.maxDocumentChars ?? 9000
  const maxMemoryChars = options.maxMemoryChars ?? 1800

  const items: Hit[] = []
  const blocks: string[] = []
  const warnings: string[] = []

  let documentChars = 0
  for (const hit of options.hits) {
    const text = truncate(hit.chunk.text, maxCharsPerDoc)
    if (documentChars + text.length > maxDocumentChars && items.some((item) => item.kind !== 'memory')) {
      warnings.push(`知识库资料超出长度预算，已丢弃 ${options.hits.length - items.length} 段。`)
      break
    }
    items.push(hit)
    blocks.push(`[${items.length}] 知识库 · 文档：${hit.chunk.docTitle} ｜ 位置：${hit.chunk.locatorLabel}\n${text}`)
    documentChars += text.length
  }

  let memoryChars = 0
  for (const memory of options.memories) {
    const hit = memoryToHit(memory)
    const text = truncate(hit.chunk.text, maxCharsPerMemory)
    if (memoryChars + text.length > maxMemoryChars && memoryChars > 0) {
      warnings.push('历史对话记忆超出长度预算，已丢弃部分片段。')
      break
    }
    items.push(hit)
    blocks.push(
      `[${items.length}] 历史对话 · 会话：${hit.chunk.docTitle} ｜ 时间：${hit.chunk.locatorLabel}\n${text}`,
    )
    memoryChars += text.length
  }

  const sections: string[] = []
  if (options.skill !== undefined && options.skill.body.length > 0) {
    sections.push(`【当前技能：${options.skill.name}】\n${options.skill.body}`)
  }
  if (options.constraints !== undefined && options.constraints.length > 0) {
    sections.push(['【限制】', ...options.constraints.map((item) => `- ${item}`)].join('\n'))
  }
  if (options.summary.length > 0) {
    sections.push(`【历史对话摘要】\n${options.summary}`)
  }
  if (blocks.length > 0) {
    sections.push(`【资料与记忆（编号引用）】\n${blocks.join('\n\n')}`)
  }
  if (options.toolSources !== undefined && options.toolSources.length > 0) {
    const lines = options.toolSources.map((source) =>
      source.kind === 'mcp'
        ? `- MCP 服务器「${source.name}」：${source.tools.join('、')}`
        : `- 宿主内置工具：${source.tools.join('、')}`,
    )
    sections.push(
      [
        '【可用工具】',
        ...lines,
        '工具由宿主代你执行：MCP 服务器来自 Model Context Protocol，内置工具直接运行在本项目里。',
        '需要实时信息、精确计算或读写文件时优先调用工具，不要凭空猜测。',
        '编号 [n] 只对应上面的【资料与记忆】条目；工具返回的内容不是编号资料，引用工具结果时不要标注编号（可以写出处网站名）。',
        '如果用户问"刚才用了 MCP 吗""这个工具哪来的"，回答：是，工具是通过 MCP 接入的，并说明用了哪个服务器与哪个工具。',
        '写操作直接调用工具即可：宿主会自动弹确认框让用户决定，不要先在回答里问一遍"要不要执行"。',
        '如果工具返回"用户拒绝执行"，如实告知用户没有写入，不要假装已经完成。',
      ].join('\n'),
    )
  }

  const system = sections.length > 0 ? `${AGENT_SYSTEM_PROMPT}\n\n${sections.join('\n\n')}` : AGENT_SYSTEM_PROMPT

  const history: ChatMessage[] = options.recent.map((turn) => ({
    role: turn.role,
    content: turn.content,
  }))
  // 对话以用户消息开头更符合模型预期：压缩边界可能落在助理回复上
  while (history.length > 0 && history[0]?.role === 'assistant') history.shift()

  return {
    messages: [{ role: 'system', content: system }, ...history, { role: 'user', content: question }],
    items,
    warnings,
  }
}
