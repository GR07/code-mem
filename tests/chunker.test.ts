import test from 'node:test'
import assert from 'node:assert/strict'
import { chunkDocument } from '../src/ingest/chunker.ts'
import type { ParsedBlock, ParsedDoc } from '../src/types.ts'

const OPTIONS = { maxChars: 200, overlapChars: 50, minChars: 40 }

function makeDoc(blocks: ParsedBlock[], docTitle = '测试文档'): ParsedDoc {
  return {
    docId: 'd1',
    docTitle,
    sourcePath: 'test.md',
    ext: '.md',
    bytes: 100,
    hash: 'hash',
    blocks,
    warnings: [],
  }
}

test('按章节分组：块不跨章节，位置标签带章节路径', () => {
  const chunks = chunkDocument(
    makeDoc([
      { text: '部署', headingPath: ['部署'] },
      { text: '先安装依赖再启动服务。', headingPath: ['部署'] },
      { text: '环境变量', headingPath: ['部署', '环境变量'] },
      { text: 'AURORA_DB_URL 必填。', headingPath: ['部署', '环境变量'] },
    ]),
    OPTIONS,
  )

  assert.equal(chunks.length, 2)
  assert.equal(chunks[0]?.locatorLabel, '§ 部署')
  assert.equal(chunks[1]?.locatorLabel, '§ 部署 › 环境变量')
  assert.ok(chunks[1]?.text.includes('AURORA_DB_URL'))
})

test('滑动窗口：相邻块共享重叠内容，长度受控', () => {
  const sentence = '这是用于测试重叠的句子。'
  const text = Array.from({ length: 40 }, () => sentence).join('')
  const chunks = chunkDocument(makeDoc([{ text }]), OPTIONS)

  assert.ok(chunks.length >= 3, `期望至少 3 个块，实际 ${chunks.length}`)
  for (let i = 0; i + 1 < chunks.length; i++) {
    const head = (chunks[i + 1]?.text ?? '').slice(0, 12)
    assert.ok((chunks[i]?.text ?? '').includes(head), '相邻块应当有重叠内容')
  }
  for (const chunk of chunks) {
    assert.ok(chunk.text.length <= OPTIONS.maxChars + 100, `块过长：${chunk.text.length}`)
  }
})

test('过短的尾块会并入上一块', () => {
  const chunks = chunkDocument(
    makeDoc([{ text: '甲'.repeat(200) }, { text: '尾巴。' }]),
    { maxChars: 200, overlapChars: 0, minChars: 60 },
  )
  assert.equal(chunks.length, 1)
  assert.ok(chunks[0]?.text.endsWith('尾巴。'))
})

test('按页分组：不同页的块不会混在一起', () => {
  const chunks = chunkDocument(
    makeDoc([
      { text: '第一页的内容。', page: 1 },
      { text: '第二页的内容。', page: 2 },
    ]),
    OPTIONS,
  )
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0]?.locatorLabel, '第 1 页')
  assert.equal(chunks[1]?.locatorLabel, '第 2 页')
})

test('块 ID 稳定可复现，embedText 带文档标题前缀', () => {
  const doc = makeDoc([{ text: 'AURORA_DB_URL 必填。', headingPath: ['部署'] }], '部署指南')
  const first = chunkDocument(doc, OPTIONS)
  const second = chunkDocument(doc, OPTIONS)

  assert.deepEqual(first.map((chunk) => chunk.chunkId), second.map((chunk) => chunk.chunkId))
  assert.equal(first[0]?.chunkId, 'd1-001')
  assert.ok(first[0]?.embedText.startsWith('部署指南 > 部署'))
  assert.ok(first[0]?.embedText.includes('AURORA_DB_URL'))
  assert.equal(first[0]?.text.includes('部署指南'), false, '标题前缀不应污染正文')
})

test('空文档产出空数组', () => {
  assert.deepEqual(chunkDocument(makeDoc([]), OPTIONS), [])
})

test('块内换行被保留：表格行与列表项不会挤成一行', () => {
  const chunks = chunkDocument(makeDoc([{ text: '| 变量 | 默认值 |\n| AURORA_DB_URL | 无 |' }]), OPTIONS)
  assert.equal(chunks[0]?.text, '| 变量 | 默认值 |\n| AURORA_DB_URL | 无 |')
})

test('章节路径里的文档标题不会重复出现在位置标签里', () => {
  const chunks = chunkDocument(
    makeDoc([{ text: '正文。', headingPath: ['测试文档', '小节'] }]),
    OPTIONS,
  )
  assert.equal(chunks[0]?.locatorLabel, '§ 小节')
})

test('只有标题、没有正文的组不会单独成块', () => {
  const chunks = chunkDocument(
    makeDoc([
      { text: '测试文档', headingPath: ['测试文档'] },
      { text: '小节', headingPath: ['测试文档', '小节'] },
      { text: '正文内容。', headingPath: ['测试文档', '小节'] },
    ]),
    OPTIONS,
  )
  assert.equal(chunks.length, 1)
  assert.ok(!chunks.some((chunk) => chunk.text.trim() === '测试文档'))
})

test('整篇只有标题时仍然保留一个块', () => {
  const chunks = chunkDocument(makeDoc([{ text: '只有标题', headingPath: ['只有标题'] }]), OPTIONS)
  assert.equal(chunks.length, 1)
})
