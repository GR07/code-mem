import test from 'node:test'
import assert from 'node:assert/strict'
import { parseConfig } from '../src/config.ts'

test('mock 模式不需要 API Key，默认参数可用', () => {
  const config = parseConfig({ RAG_PROVIDER: 'mock' })
  assert.equal(config.provider, 'mock')
  assert.equal(config.embedModel, 'text-embedding-v4')
  assert.equal(config.embedDim, 1024)
  assert.equal(config.retrievalMode, 'hybrid')
  assert.equal(config.retriever, 'local')
})

test('dashscope 模式缺少 API Key 时给出可操作的报错', () => {
  assert.throws(() => parseConfig({}), /DASHSCOPE_API_KEY/)
})

test('向量维度与模型不匹配时直接报错', () => {
  assert.throws(
    () => parseConfig({ RAG_PROVIDER: 'mock', RAG_EMBED_MODEL: 'text-embedding-v3', RAG_EMBED_DIM: '2048' }),
    /text-embedding-v3 不支持 2048 维/,
  )
})

test('批量条数超过模型上限时直接报错', () => {
  assert.throws(() => parseConfig({ RAG_PROVIDER: 'mock', RAG_EMBED_BATCH: '20' }), /最多 10 条/)
})

test('重叠长度不小于块长度时直接报错', () => {
  assert.throws(
    () => parseConfig({ RAG_PROVIDER: 'mock', RAG_CHUNK_CHARS: '600', RAG_CHUNK_OVERLAP: '600' }),
    /RAG_CHUNK_OVERLAP/,
  )
})

test('候选数小于 topK 时报错', () => {
  assert.throws(
    () => parseConfig({ RAG_PROVIDER: 'mock', RAG_CANDIDATES: '3', RAG_TOP_K: '6' }),
    /RAG_CANDIDATES/,
  )
})

test('百炼检索缺少业务空间与知识库 ID 时给出提示', () => {
  assert.throws(
    () => parseConfig({ RAG_PROVIDER: 'mock', RAG_RETRIEVER: 'bailian' }),
    /BAILIAN_WORKSPACE_ID/,
  )
})

test('非法布尔值会被拒绝而不是静默当成 false', () => {
  assert.throws(() => parseConfig({ RAG_PROVIDER: 'mock', RAG_RERANK: 'maybe' }), /RAG_RERANK/)
})

test('BAILIAN_EXTRA_BODY 必须是 JSON 对象', () => {
  assert.throws(
    () => parseConfig({ RAG_PROVIDER: 'mock', BAILIAN_EXTRA_BODY: '[1,2]' }),
    /BAILIAN_EXTRA_BODY/,
  )
})
