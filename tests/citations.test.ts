import test from 'node:test'
import assert from 'node:assert/strict'
import { buildReferences, formatScore, parseCitations, toRetrievedDocs } from '../src/answer/citations.ts'
import type { Chunk, Hit } from '../src/types.ts'

function makeHit(chunkId: string, text: string, scores: Hit['scores'] = { dense: 0.8 }): Hit {
  const chunk: Chunk = {
    chunkId,
    docId: 'doc',
    docTitle: `${chunkId} 文档`,
    sourcePath: `${chunkId}.md`,
    index: 0,
    text,
    embedText: text,
    contentHash: chunkId,
    locator: { page: 3 },
    locatorLabel: '第 3 页',
    charCount: text.length,
  }
  return { chunk, score: 0.8, scores }
}

test('引用按首次出现顺序重新编号', () => {
  const parsed = parseCitations('[2] 先说结论，[1] 再说依据。', 2)
  assert.deepEqual(parsed.citedIndices, [2, 1])
  assert.equal(parsed.text, '[1] 先说结论，[2] 再说依据。')
  assert.deepEqual(parsed.droppedIndices, [])
})

test('重复引用保持首次编号', () => {
  const parsed = parseCitations('第一条[1]，第二条[2]，再回到[1]。', 2)
  assert.deepEqual(parsed.citedIndices, [1, 2])
  assert.equal(parsed.text, '第一条[1]，第二条[2]，再回到[1]。')
})

test('不存在的编号被剔除并记录', () => {
  const parsed = parseCitations('结论见 [7]。另外 [0] 也不合法。', 3)
  assert.deepEqual(parsed.droppedIndices, [7, 0])
  assert.deepEqual(parsed.citedIndices, [])
  assert.equal(parsed.text, '结论见。另外 也不合法。')
})

test('没有引用时不报错', () => {
  const parsed = parseCitations('这是一段没有标注来源的回答。', 5)
  assert.deepEqual(parsed.citedIndices, [])
  assert.equal(parsed.text, '这是一段没有标注来源的回答。')
})

test('参考文献映射回正确的片段', () => {
  const hits = [makeHit('c1', '第一段原文'), makeHit('c2', '第二段原文')]
  const references = buildReferences([2, 1], hits)

  assert.equal(references.length, 2)
  assert.equal(references[0]?.index, 1)
  assert.equal(references[0]?.chunkId, 'c2')
  assert.equal(references[1]?.chunkId, 'c1')
  assert.equal(references[0]?.locatorLabel, '第 3 页')
  assert.ok(references[0]?.scoreLabel.includes('相似度'))
})

test('检索展示标记出哪些段落被引用', () => {
  const hits = [makeHit('c1', '第一段'), makeHit('c2', '第二段')]
  const docs = toRetrievedDocs(hits, new Set([2]))

  assert.equal(docs.length, 2)
  assert.equal(docs[0]?.cited, false)
  assert.equal(docs[1]?.cited, true)
})

test('分数标签覆盖三种召回形态', () => {
  assert.equal(formatScore(makeHit('c1', 'x', { dense: 0.823 })), '相似度 82%')
  assert.equal(
    formatScore(makeHit('c1', 'x', { dense: 0.8, bm25: 12.34 })),
    '向量 80% · 关键词 12.3',
  )
  assert.equal(formatScore(makeHit('c1', 'x', { rerank: 8.4 })), '重排 8.4/10')
  assert.equal(formatScore(makeHit('c1', 'x', {})), '分数 0.800')
})
