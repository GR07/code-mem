/**
 * 技能包测试：加载、解析、路由、查询改写。
 *
 * 技能的价值全在"按场景选对 + 提示词注入正确"，所以这两条是测试重点。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MockChat } from '../src/llm/chat.ts'
import type { ChatModel } from '../src/llm/chat.ts'
import { parseSkill, SkillRegistry } from '../src/skills/loader.ts'
import { SkillRouter } from '../src/skills/router.ts'
import { rewriteQuery } from '../src/skills/rewrite.ts'
import { extractNoteTerm } from '../src/skills/note.ts'

const SAMPLE = `---
id: demo-skill
name: 演示技能
description: 用来测试解析
intents: 是什么, 为什么
rewrite: false
hybrid: true
rerank: true
kb: false
tools: demo__now, read_file
default: true
---

## 流程

这里是正文。
`

test('技能解析：frontmatter 字段与默认值', () => {
  const skill = parseSkill(SAMPLE, 'demo.md')
  assert.equal(skill.id, 'demo-skill')
  assert.equal(skill.name, '演示技能')
  assert.deepEqual(skill.intents, ['是什么', '为什么'])
  assert.deepEqual(skill.retrieval, { rewrite: false, hybrid: true, rerank: true, kb: false })
  assert.deepEqual(skill.tools, ['demo__now', 'read_file'])
  assert.equal(skill.isDefault, true)
  assert.match(skill.body, /这里是正文/)
})

test('技能解析：缺 frontmatter 或必填字段要报错', () => {
  assert.throws(() => parseSkill('没有 frontmatter 的内容', 'bad.md'), /缺少 frontmatter/)
  assert.throws(() => parseSkill('---\nname: 只有名字\n---\n正文', 'bad.md'), /缺少必填字段/)
})

test('技能加载：目录里的 md 全部装载，坏文件跳过', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-skills-'))
  try {
    await writeFile(path.join(dir, 'a.md'), SAMPLE, 'utf8')
    await writeFile(
      path.join(dir, 'b.md'),
      '---\nid: b\nname: 第二个\nintents: 最新\nkb: false\n---\n正文 B',
      'utf8',
    )
    await writeFile(path.join(dir, 'c.md'), '写坏了，没有 frontmatter', 'utf8')

    const registry = await SkillRegistry.load(dir)
    assert.equal(registry.size, 2, '坏文件应当被跳过')
    assert.ok(registry.find('demo-skill'))
    assert.ok(registry.find('b'))
    assert.equal(registry.all()[0]?.id, 'demo-skill', '按文件名排序：a.md 在前')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('关键词路由：命中意图选对应技能，没命中走默认技能', async () => {
  const skills = new SkillRegistry([
    parseSkill(SAMPLE, 'demo.md'),
    parseSkill(
      '---\nid: search\nname: 联网搜索\nintents: 最新, 新闻\nkb: false\n---\n正文',
      'search.md',
    ),
  ])
  const router = new SkillRouter({ registry: skills, mode: 'keyword' })

  const byKeyword = await router.route('最近有什么新闻？')
  assert.equal(byKeyword?.skill.id, 'search')
  assert.match(byKeyword?.reason ?? '', /关键词命中/)

  const fallback = await router.route('今天天气怎么样')
  assert.equal(fallback?.skill.id, 'demo-skill', '没命中应走 default: true 的技能')
  assert.match(fallback?.reason ?? '', /默认技能/)
})

test('LLM 路由：模型选中的技能生效', async () => {
  const skills = new SkillRegistry([
    parseSkill(SAMPLE, 'demo.md'),
    parseSkill('---\nid: search\nname: 联网搜索\nintents: 最新\nkb: false\n---\n正文', 'search.md'),
  ])
  const router = new SkillRouter({ registry: skills, mode: 'llm', chat: new MockChat() })

  const route = await router.route('帮我查最新消息')
  assert.ok(route)
  assert.equal(route?.skill.id, 'demo-skill', 'MockChat 取候选列表第一个')
})

test('查询改写：解析出改写问句与扩展查询', async () => {
  const result = await rewriteQuery({ chat: new MockChat(), question: '它的默认值是多少？' })
  assert.equal(result.used, true)
  assert.equal(result.rewritten, '它的默认值是多少？')
  assert.ok(result.expansions.length > 0, '应当生成至少一条扩展查询')
  assert.equal(result.intent, '概念解释')
  assert.equal(result.error, undefined)
})

test('技能解析：note-on-empty 开关能读出来', () => {
  const skill = parseSkill(
    '---\nid: x\nname: 测试\nnote-on-empty: true\ntools: write_note\n---\n正文',
    'x.md',
  )
  assert.equal(skill.noteOnEmpty, true)
  assert.deepEqual(skill.tools, ['write_note'])

  const plain = parseSkill('---\nid: y\nname: 不带\n---\n正文', 'y.md')
  assert.equal(plain.noteOnEmpty, false, '默认不开')
})

test('技能路由：AI Agent 问题命中 ai-agent，而不是默认的检索技能', async () => {
  const dir = path.resolve(import.meta.dirname, '..', 'skills')
  const registry = await SkillRegistry.load(dir)
  const router = new SkillRouter({ registry, mode: 'keyword' })

  const agentQuestion = await router.route('ReAct 框架是怎么工作的？')
  assert.equal(agentQuestion?.skill.id, 'ai-agent', `实际命中：${agentQuestion?.skill.id}`)

  const retrievalQuestion = await router.route('位置编码的原理是什么？')
  assert.equal(retrievalQuestion?.skill.id, 'retrieval-qa')

  const newsQuestion = await router.route('最新有什么新闻？')
  assert.equal(newsQuestion?.skill.id, 'web-search')
})

test('笔记标题：模型可用时用模型结果，失败时退回启发式', async () => {
  const byModel = await extractNoteTerm({ chat: new MockChat(), question: 'ReAct 框架是怎么工作的？' })
  assert.equal(byModel, 'ReAct')

  const broken: ChatModel = {
    model: 'broken',
    async complete() {
      throw new Error('网络不可用')
    },
    async *stream() {
      // 不需要
    },
  }
  const byFallback = await extractNoteTerm({ chat: broken, question: '多智能体编排是怎么实现的？' })
  assert.ok(byFallback.length > 0)
  assert.ok(byFallback.length <= 12, `兜底标题不应太长：${byFallback}`)
  assert.ok(!byFallback.includes('？'))
})
