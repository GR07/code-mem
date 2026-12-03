import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AppConfig } from '../src/config.ts'
import { parseConfig } from '../src/config.ts'
import { ingest } from '../src/ingest/indexer.ts'
import { createEmbedder } from '../src/llm/embedder.ts'
import { createRuntime } from '../src/runtime.ts'

interface Fixture {
  root: string
  docsDir: string
  indexDir: string
  config: AppConfig
}

async function setup(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'ragkb-pipe-'))
  const docsDir = path.join(root, 'docs')
  const indexDir = path.join(root, 'index')
  await mkdir(docsDir, { recursive: true })
  await writeFile(
    path.join(docsDir, '部署.md'),
    '# 部署指南\n\n## 环境变量\n\nAURORA_DB_URL 是必填项，缺少时服务会直接退出。\n',
  )
  await writeFile(path.join(docsDir, '计费.md'), '# 计费说明\n\n标准版按实例计费，专业版按 RCU 计费。\n')

  const config: AppConfig = {
    ...parseConfig({ RAG_PROVIDER: 'mock', RAG_CHUNK_CHARS: '300', RAG_CHUNK_OVERLAP: '60' }),
    docsDir,
    indexDir,
  }
  return { root, docsDir, indexDir, config }
}

function runIngest(fixture: Fixture) {
  return ingest({
    docsDir: fixture.docsDir,
    indexDir: fixture.indexDir,
    chunking: fixture.config.chunking,
    embedder: createEmbedder(fixture.config),
  })
}

test('入库 → 问答 → 引用溯源：整条链路可以跑通', async () => {
  const fixture = await setup()
  try {
    const report = await runIngest(fixture)
    assert.equal(report.added.length, 2)
    assert.ok(report.chunks >= 2, `期望至少 2 个片段，实际 ${report.chunks}`)
    assert.equal(report.failed.length, 0)

    const runtime = await createRuntime(fixture.config)
    const result = await runtime.answers.ask('部署需要哪个必填环境变量？')

    assert.ok(result.retrieved.length > 0, '应当召回至少一段')
    assert.ok(result.references.length > 0, '答案应当带引用')
    assert.match(result.answer, /\[\d+\]/)
    assert.ok(result.references.some((item) => item.docTitle === '部署指南'))
    assert.equal(result.stats.cited, result.references.length)

    for (const reference of result.references) {
      assert.ok(reference.locatorLabel.length > 0, '引用必须带位置')
      assert.ok(reference.snippet.length > 0, '引用必须带原文片段')
      assert.ok(reference.scoreLabel.length > 0)
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('增量入库：未变更的文档不会重新向量化', async () => {
  const fixture = await setup()
  try {
    const first = await runIngest(fixture)
    const second = await runIngest(fixture)

    assert.deepEqual([...second.unchanged].sort(), ['计费.md', '部署.md'].sort())
    assert.equal(second.updated.length, 0)
    assert.equal(second.chunksEmbedded, 0)
    assert.equal(second.chunks, first.chunks)
    assert.equal(second.uniqueTextsEmbedded, 0)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('增量入库：修改一个文档只重算它，删除文档会从索引移除', async () => {
  const fixture = await setup()
  try {
    await runIngest(fixture)

    await writeFile(
      path.join(fixture.docsDir, '计费.md'),
      '# 计费说明\n\n标准版按实例计费，专业版按 RCU 计费，试用期 30 天。\n',
    )
    const updated = await runIngest(fixture)
    assert.deepEqual(updated.updated, ['计费.md'])
    assert.deepEqual(updated.unchanged, ['部署.md'])

    await unlink(path.join(fixture.docsDir, '计费.md'))
    const removed = await runIngest(fixture)
    assert.deepEqual(removed.removed, ['计费.md'])
    assert.equal(removed.added.length + removed.updated.length, 0)

    const runtime = await createRuntime(fixture.config)
    assert.equal(runtime.index?.manifest.docs.length, 1)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('--force 只重切不重算：内容没变时向量全部复用', async () => {
  const fixture = await setup()
  try {
    const first = await runIngest(fixture)
    assert.ok(first.chunksEmbedded > 0)

    const forced = await ingest({
      docsDir: fixture.docsDir,
      indexDir: fixture.indexDir,
      chunking: fixture.config.chunking,
      embedder: createEmbedder(fixture.config),
      force: true,
    })
    assert.equal(forced.chunksEmbedded, 0, '内容没变的片段不应重新向量化')
    assert.equal(forced.chunksReused, first.chunks)
    assert.equal(forced.chunks, first.chunks)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('标题重名的文档用文件名区分，且反复入库不会叠加后缀', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ragkb-dup-'))
  const docsDir = path.join(root, 'docs')
  const indexDir = path.join(root, 'index')
  try {
    await mkdir(docsDir, { recursive: true })
    // 两篇文档的一级标题都是「N-gram」，但内容不同
    await writeFile(path.join(docsDir, '1.N-gram.md'), '# N-gram\n\n三元模型用前三个词预测下一个词。\n')
    await writeFile(path.join(docsDir, '演进过程.md'), '# N-gram\n\n统计语言模型依赖语料频次。\n')

    const config: AppConfig = { ...parseConfig({ RAG_PROVIDER: 'mock' }), docsDir, indexDir }
    const run = () =>
      ingest({
        docsDir,
        indexDir,
        chunking: config.chunking,
        embedder: createEmbedder(config),
      })

    await run()
    const runtime = await createRuntime(config)
    const titles = (runtime.index?.manifest.docs ?? []).map((doc) => doc.docTitle).sort()
    assert.deepEqual(titles, ['N-gram（1.N-gram）', 'N-gram（演进过程）'].sort())

    await run()
    const again = await createRuntime(config)
    const titlesAgain = (again.index?.manifest.docs ?? []).map((doc) => doc.docTitle).sort()
    assert.deepEqual(titlesAgain, titles, '重复入库不应叠加后缀')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('索引缺失时给出可操作的提示', async () => {
  const fixture = await setup()
  try {
    const config: AppConfig = { ...fixture.config, indexDir: path.join(fixture.root, 'not-built') }
    await assert.rejects(() => createRuntime(config), /npm run ingest/)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})
