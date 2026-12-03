/**
 * 工具层测试：参数校验、宿主工具执行、写操作确认。
 *
 * 这三块是"自定义工具定义 + 参数校验 + 调用执行"里最容易出错的部分：
 * 校验错了会误拒合法调用，确认漏了会写坏磁盘。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runToolLoop } from '../src/agent/tool-loop.ts'
import type { ChatModel } from '../src/llm/chat.ts'
import { createBuiltinTools } from '../src/tools/builtin.ts'
import { HostToolRegistry, Toolbox } from '../src/tools/toolbox.ts'
import { defineTool } from '../src/tools/types.ts'
import { validateArguments } from '../src/tools/validate.ts'

test('参数校验：类型、必填、枚举、范围、多余字段', () => {
  const schema = {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 2 },
      count: { type: 'integer', minimum: 1, maximum: 10 },
      mode: { type: 'string', enum: ['fast', 'deep'] },
    },
    required: ['query'],
    additionalProperties: false,
  }

  assert.equal(validateArguments(schema, { query: '位置编码', count: 3, mode: 'fast' }).ok, true)

  const wrongType = validateArguments(schema, { query: '位置编码', count: '3' })
  assert.equal(wrongType.ok, false)
  assert.match(wrongType.errors[0] ?? '', /参数 count 应为 integer/)

  const missing = validateArguments(schema, { count: 3 })
  assert.match(missing.errors.join('；'), /缺少必填参数 query/)

  const badEnum = validateArguments(schema, { query: '位置编码', mode: 'ultra' })
  assert.match(badEnum.errors.join('；'), /必须是 "fast" \/ "deep" 之一/)

  const outOfRange = validateArguments(schema, { query: '位置编码', count: 99 })
  assert.match(outOfRange.errors.join('；'), /不能大于 10/)

  const extra = validateArguments(schema, { query: '位置编码', unexpected: 1 })
  assert.match(extra.errors.join('；'), /不认识的参数 unexpected/)

  const tooShort = validateArguments(schema, { query: 'a' })
  assert.match(tooShort.errors.join('；'), /长度不能少于 2/)
})

test('工具箱：宿主工具正常执行、参数错误被拦下、未知工具有提示', async () => {
  const echo = defineTool({
    name: 'echo',
    description: '原样返回',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    handler: async (args) => ({ ok: true, text: `echo:${String(args.text)}` }),
  })

  const toolbox = new Toolbox({ host: new HostToolRegistry([echo]) })
  assert.equal(toolbox.hasTools, true)
  assert.equal(toolbox.tools[0]?.function.name, 'echo')

  const ok = await toolbox.call('echo', { text: '你好' })
  assert.equal(ok.ok, true)
  assert.equal(ok.text, 'echo:你好')
  assert.equal(ok.server, 'host')

  const invalid = await toolbox.call('echo', { text: 123 })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.invalid, true)
  assert.match(invalid.text, /参数校验失败/)

  const unknown = await toolbox.call('nope', {})
  assert.equal(unknown.ok, false)
  assert.match(unknown.text, /没有名为 nope 的工具.*echo/)
})

test('内置工具：写笔记、读文件、路径穿越被拒绝', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ragkb-tools-'))
  try {
    const tools = createBuiltinTools({ dataDir: root })
    const toolbox = new Toolbox({ host: new HostToolRegistry(tools) })

    // 写操作需要确认
    assert.equal(toolbox.needsConfirmation('write_note'), true)
    assert.equal(toolbox.needsConfirmation('read_file'), false)

    const written = await toolbox.call('write_note', { title: '周会纪要', content: '讨论了三件事。' })
    assert.equal(written.ok, true, written.text)
    const file = path.join(root, 'notes', '周会纪要.md')
    const content = await readFile(file, 'utf8')
    assert.match(content, /讨论了三件事/)

    const listed = await toolbox.call('list_notes', {})
    assert.match(listed.text, /周会纪要\.md/)

    const read = await toolbox.call('read_file', { path: 'notes/周会纪要.md' })
    assert.equal(read.ok, true)
    assert.match(read.text, /讨论了三件事/)

    const escape = await toolbox.call('read_file', { path: '../config.ts' })
    assert.equal(escape.ok, false)
    assert.match(escape.text, /只能访问数据目录内/)

    const missing = await toolbox.call('read_file', { path: 'notes/不存在.md' })
    assert.equal(missing.ok, false)
    assert.match(missing.text, /文件不存在/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/** 造一个"第一轮调 write_note、第二轮收尾"的假模型。 */
function writeNoteChat(): ChatModel {
  let round = 0
  return {
    model: 'fake-writer',
    async complete() {
      round++
      if (round === 1) {
        return {
          text: '',
          reasoning: '',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function' as const,
              function: { name: 'write_note', arguments: JSON.stringify({ title: '测试笔记', content: '内容' }) },
            },
          ],
          usage: { promptTokens: 0, completionTokens: 0 },
          finishReason: 'tool_calls',
        }
      }
      return {
        text: '好的，已处理。',
        reasoning: '',
        toolCalls: [],
        usage: { promptTokens: 0, completionTokens: 0 },
        finishReason: 'stop',
      }
    },
    async *stream() {
      // 这个用例只走非流式路径
    },
  }
}

test('写操作确认：用户拒绝时工具不执行、磁盘不被修改', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ragkb-confirm-'))
  try {
    const toolbox = new Toolbox({
      host: new HostToolRegistry(createBuiltinTools({ dataDir: root })),
    })

    const events: string[] = []
    for await (const event of runToolLoop({
      chat: writeNoteChat(),
      messages: [{ role: 'user', content: '帮我记个笔记' }],
      toolbox,
      confirmTool: async () => false,
    })) {
      if (event.type === 'tool') events.push(`${event.call.name}:${event.call.ok}:${event.call.preview}`)
    }

    assert.ok(events[0]?.includes('write_note:false'), `应当被拒绝，实际：${events.join(' | ')}`)
    assert.match(events[0] ?? '', /用户拒绝执行/)
    await assert.rejects(() => readFile(path.join(root, 'notes', '测试笔记.md'), 'utf8'), /ENOENT/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('写操作确认：用户允许时才真正写入', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ragkb-confirm-'))
  try {
    const toolbox = new Toolbox({
      host: new HostToolRegistry(createBuiltinTools({ dataDir: root })),
    })

    for await (const _event of runToolLoop({
      chat: writeNoteChat(),
      messages: [{ role: 'user', content: '帮我记个笔记' }],
      toolbox,
      confirmTool: async () => true,
    })) {
      // 只关心副作用
    }

    const content = await readFile(path.join(root, 'notes', '测试笔记.md'), 'utf8')
    assert.match(content, /内容/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
