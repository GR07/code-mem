/**
 * MCP 配置解析测试：兼容性（mcpServers / servers）与环境变量展开。
 *
 * 这两点是"把别人的 MCP 配置直接抄过来就能用"和"密钥不进仓库"的前提。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expandEnv, McpRegistry, normalizeServerConfig } from '../src/mcp/registry.ts'

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..')

test('兼容 Claude Desktop 的 mcpServers 写法：有 command 就是 stdio', () => {
  const config = normalizeServerConfig('deepseek-scout', {
    command: 'uvx',
    args: ['deepseek-scout-mcp@latest'],
    env: { DEEPSEEK_API_KEY: 'sk-test' },
    timeoutMs: 60000,
  })

  assert.equal(config.transport, 'stdio')
  assert.equal(config.command, 'uvx')
  assert.deepEqual(config.args, ['deepseek-scout-mcp@latest'])
  assert.equal(config.env?.DEEPSEEK_API_KEY, 'sk-test')
  assert.equal(config.enabled, true)
  assert.equal(config.timeoutMs, 60000)
})

test('disabled: true 视为关闭（Claude 风格的关闭开关）', () => {
  const config = normalizeServerConfig('x', { command: 'a', disabled: true })
  assert.equal(config.enabled, false)
})

test('${VAR} 会从环境变量展开', () => {
  process.env.RAGKB_TEST_TOKEN = 'secret-value'
  try {
    assert.equal(expandEnv('Bearer ${RAGKB_TEST_TOKEN}', 'x'), 'Bearer secret-value')

    const config = normalizeServerConfig('x', {
      command: 'uvx',
      args: ['--token=${RAGKB_TEST_TOKEN}'],
      env: { TOKEN: '${RAGKB_TEST_TOKEN}' },
    })
    assert.deepEqual(config.args, ['--token=secret-value'])
    assert.equal(config.env?.TOKEN, 'secret-value')
  } finally {
    delete process.env.RAGKB_TEST_TOKEN
  }
})

test('引用了未设置的环境变量时给出可操作的报错', () => {
  assert.throws(
    () => expandEnv('${RAGKB_NOT_SET_XYZ}', 'deepseek-scout'),
    /RAGKB_NOT_SET_XYZ.*\.env/,
  )
})

test('既没有 command 也没有 module 时报错', () => {
  assert.throws(() => normalizeServerConfig('empty', {}), /既没有 command/)
})

test('注册表：mcpServers 与 servers 可混用，坏配置只影响自己', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-mcpcfg-'))
  try {
    const configPath = path.join(dir, 'mcp.json')
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          // Claude 风格：只写 module，没有 transport 字段
          'demo-claude-style': { module: 'mcp-servers/demo-tools.ts' },
          broken: { command: 'uvx', env: { TOKEN: '${RAGKB_MISSING_VAR_XYZ}' } },
        },
        servers: {
          'demo-native': { transport: 'inprocess', module: 'mcp-servers/demo-tools.ts' },
        },
      }),
    )

    const registry = await McpRegistry.load(configPath, PROJECT_ROOT)
    try {
      const byName = new Map(registry.status.map((item) => [item.name, item]))
      assert.equal(byName.get('demo-claude-style')?.status, 'connected')
      assert.equal(byName.get('demo-native')?.status, 'connected')

      const broken = byName.get('broken')
      assert.equal(broken?.status, 'error')
      assert.match(broken?.error ?? '', /RAGKB_MISSING_VAR_XYZ/)
    } finally {
      await registry.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('项目自带的 mcp.json 把 deepseek-scout 配成 Node inprocess 服务器', async () => {
  // 只验证配置能解析，不真的发网络请求
  const raw = JSON.parse(await readFile(path.join(PROJECT_ROOT, 'mcp.json'), 'utf8')) as {
    mcpServers?: Record<string, Record<string, unknown>>
  }
  const entry = raw.mcpServers?.['deepseek-scout']
  assert.ok(entry, 'mcp.json 里应当声明 deepseek-scout')
  assert.equal(entry.transport, 'inprocess')
  assert.equal(entry.module, 'mcp-servers/deepseek-scout-node.ts')

  const config = normalizeServerConfig('deepseek-scout', entry)
  assert.equal(config.transport, 'inprocess')
  assert.equal(config.module, 'mcp-servers/deepseek-scout-node.ts')
  assert.equal(config.enabled, true)
})
