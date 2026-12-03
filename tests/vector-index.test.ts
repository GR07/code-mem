import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { VectorIndex } from '../src/store/vector-index.ts'
import type { IndexManifest, StoredChunk } from '../src/types.ts'

function makeStored(chunkId: string, row: number): StoredChunk {
  return {
    chunkId,
    docId: 'doc',
    docTitle: '文档',
    sourcePath: 'doc.md',
    index: row,
    text: `第 ${row} 段`,
    embedText: `第 ${row} 段`,
    contentHash: chunkId,
    locator: {},
    locatorLabel: '全文',
    charCount: 10,
    vectorRow: row,
  }
}

function makeManifest(dim: number): IndexManifest {
  return {
    formatVersion: 1,
    embeddingModel: 'mock-embedding',
    dim,
    chunkerVersion: 1,
    chunking: { maxChars: 200, overlapChars: 50, minChars: 40 },
    createdAt: new Date().toISOString(),
    docs: [
      {
        docId: 'doc',
        docTitle: '文档',
        baseTitle: '文档',
        sourcePath: 'doc.md',
        ext: '.md',
        bytes: 10,
        hash: 'h',
        chunkCount: 2,
        warnings: [],
        indexedAt: new Date().toISOString(),
      },
    ],
    totals: { docs: 1, chunks: 2 },
  }
}

test('向量索引：写入后能读回，并按余弦相似度排序', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-index-'))
  try {
    const chunks = [makeStored('c0', 0), makeStored('c1', 1)]
    // c0 指向第一维，c1 指向第二维（单位向量）
    const vectors = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0])
    await VectorIndex.save(dir, { manifest: makeManifest(4), chunks, vectors })

    const loaded = await VectorIndex.load(dir)
    assert.ok(loaded)
    assert.equal(loaded.dim, 4)
    assert.equal(loaded.stats().chunks, 2)

    const near = loaded.search(Float32Array.from([0.9, 0.1, 0, 0]), 1)
    assert.equal(near[0]?.chunk.chunkId, 'c0')
    assert.ok((near[0]?.score ?? 0) > 0.85)

    const nearSecond = loaded.search(Float32Array.from([0, 1, 0, 0]), 1)
    assert.equal(nearSecond[0]?.chunk.chunkId, 'c1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('向量索引：目录不存在时返回 null', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-index-'))
  try {
    assert.equal(await VectorIndex.load(path.join(dir, 'missing')), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('向量索引：文件互相不一致时明确报错，而不是返回错误结果', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-index-'))
  try {
    const chunks = [makeStored('c0', 0), makeStored('c1', 1)]
    // 清单声称 8 维，实际只写了 4 维的数据
    await VectorIndex.save(dir, {
      manifest: makeManifest(8),
      chunks,
      vectors: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0]),
    })
    await assert.rejects(() => VectorIndex.load(dir), /索引损坏/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('向量索引：查询维度不一致时拒绝检索', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-index-'))
  try {
    await VectorIndex.save(dir, {
      manifest: makeManifest(4),
      chunks: [makeStored('c0', 0)],
      vectors: new Float32Array([1, 0, 0, 0]),
    })
    const loaded = await VectorIndex.load(dir)
    assert.ok(loaded)
    assert.throws(() => loaded.search(new Float32Array([1, 0]), 1), /查询向量是 2 维/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
