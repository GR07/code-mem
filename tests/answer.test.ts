/**
 * 问答服务的行为测试：重点验证"该报警时报警、不该报警时不吵"。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { AnswerService, looksLikeRefusal } from '../src/answer/answerer.ts'
import { parseConfig } from '../src/config.ts'
import type { ChatModel, ChatStreamEvent } from '../src/llm/chat.ts'
import type { Retriever } from '../src/retrieve/types.ts'
import type { Chunk, Hit } from '../src/types.ts'

const CONFIG = parseConfig({ RAG_PROVIDER: 'mock' })

function makeHit(chunkId: string): Hit {
  const chunk: Chunk = {
    chunkId,
    docId: 'doc',
    docTitle: '部署指南',
    sourcePath: '01-部署指南.md',
    index: 0,
    text: 'AURORA_DB_URL 是必填项，没有默认值。',
    embedText: '部署指南\nAURORA_DB_URL 是必填项，没有默认值。',
    contentHash: chunkId,
    locator: {},
    locatorLabel: '§ 环境变量',
    charCount: 20,
  }
  return { chunk, score: 0.9, scores: { dense: 0.9 } }
}

const RETRIEVER: Retriever = {
  name: 'fake',
  search: async () => [makeHit('c1')],
}

function makeChat(answer: string): ChatModel {
  return {
    model: 'fake-chat',
    complete: async () => ({
      text: answer,
      reasoning: '',
      toolCalls: [],
      usage: { promptTokens: 10, completionTokens: 5 },
      finishReason: 'stop',
    }),
    async *stream(): AsyncGenerator<ChatStreamEvent, void, void> {
      yield { type: 'delta', text: answer }
      yield { type: 'usage', usage: { promptTokens: 10, completionTokens: 5 } }
    },
  }
}

test('正常回答带引用时，不产生"缺少引用"告警', async () => {
  const service = new AnswerService({ retriever: RETRIEVER, chat: makeChat('AURORA_DB_URL 必填[1]。'), config: CONFIG })
  const result = await service.ask('AURORA_DB_URL 的默认值是什么？')

  assert.equal(result.references.length, 1)
  assert.equal(result.references[0]?.docTitle, '部署指南')
  assert.ok(!result.warnings.some((warning) => warning.includes('缺少依据')))
})

test('正确地拒答时，不误报"缺少引用"', async () => {
  const service = new AnswerService({
    retriever: RETRIEVER,
    chat: makeChat('根据现有资料无法回答。提供的资料中没有提及创始团队信息。'),
    config: CONFIG,
  })
  const result = await service.ask('创始团队都有谁？')

  assert.equal(result.references.length, 0)
  assert.ok(!result.warnings.some((warning) => warning.includes('缺少依据')))
})

test('答案有内容却完全不标注引用时，仍然给出告警', async () => {
  const service = new AnswerService({
    retriever: RETRIEVER,
    chat: makeChat('把环境变量配好然后启动即可。'),
    config: CONFIG,
  })
  const result = await service.ask('怎么启动？')

  assert.ok(result.warnings.some((warning) => warning.includes('缺少依据')))
})

test('引用不存在编号时剔除并告警', async () => {
  const service = new AnswerService({
    retriever: RETRIEVER,
    chat: makeChat('结论见[1]，另一处见[9]。'),
    config: CONFIG,
  })
  const result = await service.ask('问题')

  assert.equal(result.references.length, 1)
  assert.ok(result.warnings.some((warning) => warning.includes('[9]')))
})

test('拒答识别覆盖常见说法', () => {
  assert.equal(looksLikeRefusal('根据现有资料无法回答。'), true)
  assert.equal(looksLikeRefusal('提供的资料中未提及这一点。'), true)
  assert.equal(looksLikeRefusal('没有相关的信息。'), true)
  assert.equal(looksLikeRefusal('AURORA_DB_URL 是必填项[1]。'), false)
})
