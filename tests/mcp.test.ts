/**
 * MCP 客户端与工具循环的测试。
 *
 * 用进程内传输跑一个假服务器，覆盖握手、动态发现、工具调用、数据源读取、
 * 以及"模型 → 工具 → 模型"的循环。真实的 stdio 子进程传输依赖 spawn 管道，
 * 在受限环境里会被拒绝，所以这里不测它（协议层与传输层是解耦的）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runToolLoop } from '../src/agent/tool-loop.ts'
import { buildAgentMessages } from '../src/agent/agent-context.ts'
import { HostToolRegistry, Toolbox } from '../src/tools/toolbox.ts'
import { MockChat } from '../src/llm/chat.ts'
import { McpClient } from '../src/mcp/client.ts'
import { isRequest } from '../src/mcp/protocol.ts'
import { McpRegistry } from '../src/mcp/registry.ts'
import { createInProcessTransport } from '../src/mcp/transport.ts'
import type { MessageTransport } from '../src/mcp/transport.ts'

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..')

/** 起一个最小可用的 MCP 服务器（只实现客户端会用到的几个方法）。 */
function startFakeServer(transport: MessageTransport): void {
  transport.setHandlers({
    onMessage: (message) => {
      if (!isRequest(message)) return
      const respond = (result: unknown): void => {
        transport.send({ jsonrpc: '2.0', id: message.id, result })
      }
      const params = (message.params ?? {}) as Record<string, unknown>

      switch (message.method) {
        case 'initialize':
          respond({
            protocolVersion: '2025-06-18',
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'fake-server', version: '1.0.0' },
          })
          break
        case 'tools/list':
          respond({
            tools: [
              {
                name: 'echo',
                description: '原样回显输入',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
              },
            ],
          })
          break
        case 'tools/call': {
          const args = (params.arguments ?? {}) as Record<string, unknown>
          respond({ content: [{ type: 'text', text: `echo:${String(args.text ?? '')}` }] })
          break
        }
        case 'resources/list':
          respond({ resources: [{ uri: 'file://note.md', name: 'note.md', mimeType: 'text/markdown' }] })
          break
        case 'resources/read':
          respond({ contents: [{ uri: 'file://note.md', text: '这是资源内容' }] })
          break
        default:
          transport.send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: `未实现：${message.method}` },
          })
      }
    },
  })
}

/**
 * 用一个只含内置 demo 服务器的临时配置建注册表。
 *
 * 不直接读项目根目录的 mcp.json：那里还有 deepseek-scout（真实网络服务），
 * 测试既不该依赖它是否可用，也不该受使用者改配置影响。
 */
async function loadDemoRegistry(): Promise<{ registry: McpRegistry; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-mcp-demo-'))
  const configPath = path.join(dir, 'mcp.json')
  await writeFile(
    configPath,
    JSON.stringify({
      servers: {
        demo: { transport: 'inprocess', module: 'mcp-servers/demo-tools.ts', timeoutMs: 10000 },
      },
    }),
    'utf8',
  )
  const registry = await McpRegistry.load(configPath, PROJECT_ROOT)
  return { registry, dir }
}

test('MCP 客户端：握手 → 发现工具 → 调用 → 读数据源', async () => {
  const pair = createInProcessTransport()
  startFakeServer(pair.server)

  const client = new McpClient(pair.client, { name: 'fake', timeoutMs: 3000 })
  try {
    const init = await client.initialize()
    assert.equal(init.serverInfo?.name, 'fake-server')
    assert.equal(init.protocolVersion, '2025-06-18')

    const tools = await client.listTools()
    assert.equal(tools.length, 1)
    assert.equal(tools[0]?.name, 'echo')

    const result = await client.callTool('echo', { text: '你好' })
    assert.equal(result.content?.[0]?.text, 'echo:你好')

    const resources = await client.listResources()
    assert.equal(resources[0]?.uri, 'file://note.md')

    const text = await client.readResource('file://note.md')
    assert.equal(text, '这是资源内容')
  } finally {
    await client.close()
  }
})

test('MCP 客户端：调用超时会报错而不是一直挂着', async () => {
  const pair = createInProcessTransport()
  // 服务端故意不回应
  pair.server.setHandlers({ onMessage: () => {} })

  const client = new McpClient(pair.client, { name: 'silent', timeoutMs: 120 })
  try {
    await assert.rejects(() => client.initialize(), /超时/)
  } finally {
    await client.close()
  }
})

test('MCP 注册表：连接内置服务器，工具名带命名空间', async () => {
  const { registry, dir } = await loadDemoRegistry()
  try {
    const names = registry.tools.map((tool) => tool.function.name)
    assert.ok(names.includes('demo__now'), `工具名应带命名空间，实际：${names.join(',')}`)
    assert.ok(names.includes('demo__calculator'))
    assert.ok(names.includes('demo__read_document'))
    // 有数据源时会补一个合成工具
    assert.ok(names.includes('demo__read_resource'))

    const outcome = await registry.call('demo__calculator', { expression: '(123*45+678)/3' })
    assert.equal(outcome.ok, true)
    assert.match(outcome.text, /2071/)

    const status = registry.status.find((item) => item.name === 'demo')
    assert.equal(status?.status, 'connected')
    assert.ok((status?.resources.length ?? 0) > 0, '应当发现数据源')
  } finally {
    await registry.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP 注册表：未知工具与不存在的服务器都返回失败而不是抛异常', async () => {
  const { registry, dir } = await loadDemoRegistry()
  try {
    const unknownServer = await registry.call('nope__x', {})
    assert.equal(unknownServer.ok, false)

    const unknownTool = await registry.call('demo__not_exist', {})
    assert.equal(unknownTool.ok, false)
    assert.match(unknownTool.text, /失败|未知/)
  } finally {
    await registry.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP 注册表：服务器启动失败不影响整体', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-mcp-'))
  try {
    const configPath = path.join(dir, 'mcp.json')
    await writeFile(
      configPath,
      JSON.stringify({
        servers: {
          broken: { transport: 'stdio', command: 'definitely-not-a-real-command-xyz' },
          demo: { transport: 'inprocess', module: 'mcp-servers/demo-tools.ts' },
        },
      }),
    )

    const registry = await McpRegistry.load(configPath, PROJECT_ROOT)
    try {
      const broken = registry.status.find((item) => item.name === 'broken')
      assert.equal(broken?.status, 'error')
      // 另一个服务器照常可用
      assert.ok(registry.tools.some((tool) => tool.function.name === 'demo__now'))
    } finally {
      await registry.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工具循环（流式）：思考过程边跑边推，而不是最后一次性给', async () => {
  const { registry, dir } = await loadDemoRegistry()
  try {
    const kinds: string[] = []
    let reasoning = ''
    let finished = false

    for await (const event of runToolLoop({
      chat: new MockChat(),
      messages: [{ role: 'user', content: '现在几点了？' }],
      toolbox: new Toolbox({ mcp: registry, host: new HostToolRegistry() }),
      thinking: true,
      streaming: true,
    })) {
      kinds.push(event.type)
      if (event.type === 'reasoning') reasoning += event.text
      if (event.type === 'done') finished = true
    }

    assert.ok(kinds.includes('reasoning'), `应当有思考事件，实际：${kinds.join(',')}`)
    assert.ok(kinds.includes('tool'), '应当有工具调用事件')
    assert.ok(reasoning.length > 0)
    assert.equal(finished, true)
  } finally {
    await registry.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('上下文组装：把 MCP 服务器与工具写进提示词，避免模型否认用了 MCP', () => {
  const context = buildAgentMessages('帮我搜一下', {
    summary: '',
    memories: [],
    hits: [],
    recent: [],
    toolSources: [{ name: 'deepseek-scout', kind: 'mcp', tools: ['deepseek_search', 'deepseek_fetch'] }],
  })

  const system = context.messages[0]?.content ?? ''
  assert.match(system, /【可用工具】/)
  assert.match(system, /MCP 服务器「deepseek-scout」：deepseek_search、deepseek_fetch/)
  assert.match(system, /是通过 MCP 接入的/)
})

test('工具循环：模型发起调用 → 工具执行 → 模型基于结果作答', async () => {
  const { registry, dir } = await loadDemoRegistry()
  try {
    const events: string[] = []
    let finalText = ''
    let toolCount = 0

    for await (const event of runToolLoop({
      chat: new MockChat(),
      messages: [{ role: 'user', content: '现在几点了？' }],
      toolbox: new Toolbox({ mcp: registry, host: new HostToolRegistry() }),
    })) {
      if (event.type === 'tool') {
        toolCount++
        events.push(event.call.name)
        assert.equal(event.call.ok, true)
      } else if (event.type === 'done') {
        finalText = event.result.text
      }
    }

    assert.equal(toolCount, 1, '应当调用一次工具')
    assert.match(events[0] ?? '', /^demo__/)
    assert.match(finalText, /工具返回/)
  } finally {
    await registry.close()
    await rm(dir, { recursive: true, force: true })
  }
})
