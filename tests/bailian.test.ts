/**
 * 云端知识库检索适配器的离线测试。
 *
 * 百炼该接口的返回结构官方没有完整公开，且不同空间/版本不一致，所以这里用注入的
 * `fetchImpl` 覆盖几种真实可能遇到的响应形态：`data.nodes`、JSON 字符串形式的
 * Metadata、更深一层的嵌套、以及完全没有 nodes 的情况。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import type { BailianOptions } from '../src/config.ts'
import { BailianRetriever } from '../src/retrieve/bailian-retriever.ts'

function makeOptions(overrides: Partial<BailianOptions> = {}): BailianOptions {
  return {
    workspaceId: 'llm-test',
    region: 'cn-beijing',
    indexId: 'idx123',
    topK: 5,
    extraBody: {},
    ...overrides,
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('云端检索：401 明确指出是 API Key 问题', async () => {
  const retriever = new BailianRetriever({
    bailian: makeOptions(),
    apiKey: 'sk-invalid',
    fetchImpl: async () =>
      jsonResponse({ request_id: 'r1', code: 'InvalidApiKey', message: 'Invalid API-key provided.' }, 401),
  })

  await assert.rejects(() => retriever.search('计费问题'), /API Key 无效/)
})

test('云端检索：解析 data.nodes，带上文档名、页码与章节', async () => {
  const retriever = new BailianRetriever({
    bailian: makeOptions(),
    apiKey: 'sk-test',
    fetchImpl: async () =>
      jsonResponse({
        request_id: 'r2',
        data: {
          nodes: [
            {
              Text: '标准版按实例计费，专业版按 RCU 计费。',
              Score: 0.87,
              Metadata: { doc_name: '计费说明.pdf', page_number: [3], hier_title: '计费 > 版本对比' },
            },
            {
              // 官方两份示例里 Metadata 一份是对象、一份是字符串，两种都要吃得下
              Text: '只读用户不能导出数据。',
              Score: 0.42,
              Metadata: '{"doc_name":"权限说明.pdf","page_number":[0]}',
            },
          ],
        },
      }),
  })

  const hits = await retriever.search('计费与权限')
  assert.equal(hits.length, 2)
  assert.equal(hits[0]?.chunk.docTitle, '计费说明.pdf')
  // 云端页码是 0 基：[3] 即第 4 页
  assert.equal(hits[0]?.chunk.locatorLabel, '第 4 页 · § 计费 › 版本对比')
  assert.ok(Math.abs((hits[0]?.score ?? 0) - 0.87) < 1e-9)
  assert.equal(hits[1]?.chunk.docTitle, '权限说明.pdf')
  // 页码 0 归一到第 1 页，避免出现「第 0 页」
  assert.equal(hits[1]?.chunk.locatorLabel, '第 1 页')
})

test('云端检索：片段数组藏在更深的层级时也能找到', async () => {
  const retriever = new BailianRetriever({
    bailian: makeOptions(),
    apiKey: 'sk-test',
    fetchImpl: async () =>
      jsonResponse({
        result: {
          payload: {
            nodes: [{ text: '深层节点内容', score: 0.5, metadata: { doc_name: '深层.pdf' } }],
          },
        },
      }),
  })

  const hits = await retriever.search('任意问题')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.chunk.docTitle, '深层.pdf')
  assert.equal(hits[0]?.chunk.text, '深层节点内容')
})

test('云端检索：Markdown 文档不会被标成"第 1 页"', async () => {
  const retriever = new BailianRetriever({
    bailian: makeOptions(),
    apiKey: 'sk-test',
    fetchImpl: async () =>
      jsonResponse({
        data: {
          nodes: [
            {
              text: '多头注意力机制的核心思想',
              score: 0.95,
              metadata: {
                doc_name: '3.多头注意力机制',
                title: '核心思想',
                hier_title: '',
                page_number: [0],
                doc_url: 'https://example.com/3.多头注意力机制.md?Expires=1',
              },
            },
          ],
        },
      }),
  })

  const hits = await retriever.search('多头注意力')
  assert.equal(hits[0]?.chunk.locatorLabel, '§ 核心思想')
  assert.equal(hits[0]?.chunk.locator.page, undefined)
  assert.equal(hits[0]?.chunk.docTitle, '3.多头注意力机制')
})

test('云端检索：PDF 文档保留页码', async () => {
  const retriever = new BailianRetriever({
    bailian: makeOptions(),
    apiKey: 'sk-test',
    fetchImpl: async () =>
      jsonResponse({
        data: {
          nodes: [
            {
              text: '正文',
              score: 0.8,
              metadata: {
                doc_name: '安装手册.pdf',
                page_number: [4],
                doc_url: 'https://example.com/manual.pdf?Expires=1',
              },
            },
          ],
        },
      }),
  })

  const hits = await retriever.search('安装')
  assert.equal(hits[0]?.chunk.locatorLabel, '第 5 页')
})

test('云端检索：title 里用 | 连起来的多级标题只保留首尾', async () => {
  const retriever = new BailianRetriever({
    bailian: makeOptions(),
    apiKey: 'sk-test',
    fetchImpl: async () =>
      jsonResponse({
        data: {
          nodes: [
            {
              text: '正文',
              score: 0.9,
              metadata: {
                doc_name: '8.KVCache',
                title: '那如果再预测下一个字呢|掩码自注意力机制|具体做法|结论：用空间换时间',
                doc_url: 'https://example.com/8.KVCache.md',
              },
            },
          ],
        },
      }),
  })

  const hits = await retriever.search('KV Cache')
  assert.equal(hits[0]?.chunk.locatorLabel, '§ 那如果再预测下一个字呢 … 结论：用空间换时间')
})

test('云端检索：没有片段时返回空数组而不是抛错', async () => {
  const retriever = new BailianRetriever({
    bailian: makeOptions(),
    apiKey: 'sk-test',
    fetchImpl: async () => jsonResponse({ message: 'ok' }),
  })

  assert.deepEqual(await retriever.search('任意问题'), [])
})

test('云端检索：知识库为空（nodes 是空数组）时安静返回空', async () => {
  const retriever = new BailianRetriever({
    bailian: makeOptions(),
    apiKey: 'sk-test',
    fetchImpl: async () =>
      jsonResponse({
        code: 'Success',
        status_code: 200,
        data: { total: 0, nodes: [], isDowngrade: false },
        success: true,
        message: 'success',
        request_id: 'r3',
        status: 'SUCCESS',
      }),
  })

  assert.deepEqual(await retriever.search('计费问题'), [])
})

test('云端检索：请求地址与请求体符合预期，额外字段透传', async () => {
  let captured: { url: string; init: RequestInit | undefined } | undefined

  const fetchImpl: typeof fetch = async (input, init) => {
    captured = { url: String(input), init }
    return jsonResponse({
      data: { nodes: [{ text: '内容', score: 1, metadata: { doc_name: '文档.pdf' } }] },
    })
  }

  const retriever = new BailianRetriever({
    bailian: makeOptions({ extraBody: { dense_similarity_top_k: 20 } }),
    apiKey: 'sk-test',
    fetchImpl,
  })

  await retriever.search('计费问题')

  assert.equal(
    captured?.url,
    'https://llm-test.cn-beijing.maas.aliyuncs.com/api/v1/indices/rag/index/retrieve',
  )
  assert.equal((captured?.init?.headers as Record<string, string> | undefined)?.Authorization, 'Bearer sk-test')

  const body = JSON.parse(String(captured?.init?.body)) as Record<string, unknown>
  assert.equal(body.index_id, 'idx123')
  assert.equal(body.query, '计费问题')
  assert.equal(body.dense_similarity_top_k, 20)
})

test('云端检索：可以用 BAILIAN_ENDPOINT 完全覆盖地址', async () => {
  let url = ''
  const retriever = new BailianRetriever({
    bailian: makeOptions({ endpoint: 'https://internal.example.com/retrieve' }),
    apiKey: 'sk-test',
    fetchImpl: async (input) => {
      url = String(input)
      return jsonResponse({ data: { nodes: [] } })
    },
  })

  await retriever.search('问题')
  assert.equal(url, 'https://internal.example.com/retrieve')
})
