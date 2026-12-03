import test from 'node:test'
import assert from 'node:assert/strict'
import { Bm25Index } from '../src/retrieve/bm25.ts'
import { fuseRankedLists } from '../src/retrieve/fusion.ts'
import type { Chunk } from '../src/types.ts'

function makeChunk(chunkId: string, text: string): Chunk {
  return {
    chunkId,
    docId: 'doc',
    docTitle: '文档',
    sourcePath: 'doc.md',
    index: 0,
    text,
    embedText: text,
    contentHash: chunkId,
    locator: {},
    locatorLabel: '全文',
    charCount: text.length,
  }
}

const CHUNKS = [
  makeChunk('c1', '日志里出现 E1024 表示数据库连接池耗尽，需要检查慢查询与连接泄漏。'),
  makeChunk('c2', '标准版按实例计费，专业版按 RCU 计费，试用期 30 天。'),
  makeChunk('c3', 'API Key 泄露时立即吊销并重新创建，吊销后立即生效。'),
]

test('BM25：精确术语命中排在最前', () => {
  const index = new Bm25Index(CHUNKS)
  const hits = index.search('E1024 怎么排查', 2)
  assert.equal(hits[0]?.chunk.chunkId, 'c1')
  assert.ok(hits[0]?.score && hits[0].score > 0)
})

test('BM25：中文词组可以召回', () => {
  const index = new Bm25Index(CHUNKS)
  const hits = index.search('连接池耗尽', 1)
  assert.equal(hits[0]?.chunk.chunkId, 'c1')
})

test('BM25：完全无关的查询返回空', () => {
  const index = new Bm25Index(CHUNKS)
  assert.deepEqual(index.search('量子纠缠', 3), [])
})

test('BM25：空查询返回空', () => {
  const index = new Bm25Index(CHUNKS)
  assert.deepEqual(index.search('', 3), [])
})

test('RRF：同时出现在两路召回的文档排在第一', () => {
  const a = { chunk: makeChunk('a', '') }
  const b = { chunk: makeChunk('b', '') }
  const c = { chunk: makeChunk('c', '') }

  const fused = fuseRankedLists([[a, b], [b, c]], ['dense', 'bm25'], { k: 60 })
  assert.equal(fused[0]?.chunk.chunkId, 'b')
  assert.equal(fused[0]?.ranks.dense, 2)
  assert.equal(fused[0]?.ranks.bm25, 1)
  assert.equal(fused.length, 3)
})

test('RRF：权重影响排序', () => {
  const a = { chunk: makeChunk('a', '') }
  const b = { chunk: makeChunk('b', '') }
  const lists = [[a], [b]]

  const equal = fuseRankedLists(lists, ['dense', 'bm25'])
  assert.equal(equal[0]?.chunk.chunkId, 'a')

  const weighted = fuseRankedLists(lists, ['dense', 'bm25'], { weights: [1, 3] })
  assert.equal(weighted[0]?.chunk.chunkId, 'b')
})
