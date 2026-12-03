import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseDocument } from '../src/parse/index.ts'
import { parseHtml } from '../src/parse/html.ts'
import { parseMarkdown } from '../src/parse/markdown.ts'
import { parsePlainText } from '../src/parse/text.ts'
import { buildPdf } from './helpers/pdf.ts'

test('Markdown：标题栈生成章节路径，代码围栏里的 # 不是标题', () => {
  const source = [
    '# 顶层',
    '',
    '## 安装',
    '',
    '正文 A。',
    '',
    '```bash',
    '# 这不是标题',
    'echo hi',
    '```',
    '',
    '## 配置',
    '',
    '正文 B。',
    '',
  ].join('\n')

  const { blocks, title } = parseMarkdown(source)
  assert.equal(title, '顶层')

  const bodyA = blocks.find((block) => block.text.includes('正文 A'))
  assert.deepEqual(bodyA?.headingPath, ['顶层', '安装'])

  const code = blocks.find((block) => block.text.includes('这不是标题'))
  assert.ok(code, '代码块应当作为正文保留')
  assert.deepEqual(code?.headingPath, ['顶层', '安装'])

  const bodyB = blocks.find((block) => block.text.includes('正文 B'))
  assert.deepEqual(bodyB?.headingPath, ['顶层', '配置'])
})

test('纯文本：按空行分段并记录行号', () => {
  const blocks = parsePlainText('第一段第一行\n第一段第二行\n\n第二段\n')
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0]?.lineStart, 1)
  assert.equal(blocks[0]?.lineEnd, 2)
  assert.equal(blocks[1]?.lineStart, 4)
  assert.equal(blocks[1]?.text, '第二段')
})

test('纯文本：BOM 不会污染第一个块', () => {
  const blocks = parsePlainText('\uFEFF标题行\n')
  assert.equal(blocks[0]?.text, '标题行')
})

test('HTML：抽取标题层级、拍平表格、丢弃导航噪声', () => {
  const html = [
    '<html><head><title>文档标题</title></head><body>',
    '<nav>导航菜单</nav>',
    '<h1>一级标题</h1>',
    '<p>段落一</p>',
    '<h2>二级标题</h2>',
    '<table><tr><th>变量</th><th>默认值</th></tr>',
    '<tr><td>AURORA_DB_URL</td><td>无</td></tr></table>',
    '<script>var x = 1</script>',
    '</body></html>',
  ].join('')

  const { blocks, title } = parseHtml(html)
  assert.equal(title, '文档标题')
  assert.ok(!blocks.some((block) => block.text.includes('导航菜单')))
  assert.ok(!blocks.some((block) => block.text.includes('var x')))

  const paragraph = blocks.find((block) => block.text === '段落一')
  assert.deepEqual(paragraph?.headingPath, ['一级标题'])

  const table = blocks.find((block) => block.text.includes('AURORA_DB_URL'))
  assert.equal(table?.text, '变量 | 默认值\nAURORA_DB_URL | 无')
  assert.deepEqual(table?.headingPath, ['一级标题', '二级标题'])
})

test('PDF：按页抽取文本并保留页码', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-pdf-'))
  try {
    const file = path.join(dir, 'sample.pdf')
    await writeFile(file, buildPdf(['Page one content', 'Page two content']))
    const doc = await parseDocument(file, 'sample.pdf')

    assert.equal(doc.ext, '.pdf')
    assert.ok(
      doc.blocks.some((block) => block.page === 1 && block.text.includes('Page one')),
      `第一页文本缺失：${JSON.stringify(doc.blocks)}`,
    )
    assert.ok(doc.blocks.some((block) => block.page === 2 && block.text.includes('Page two')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('PDF：扫描件（无文本图层）给出告警而不是静默返回空', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-pdf-'))
  try {
    const file = path.join(dir, 'empty.pdf')
    await writeFile(file, buildPdf(['', '']))
    const doc = await parseDocument(file, 'empty.pdf')
    assert.equal(doc.blocks.length, 0)
    assert.ok(doc.warnings.some((warning) => warning.includes('没有解析出任何文本')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('不支持的文件类型在读取前就被拒绝', async () => {
  await assert.rejects(() => parseDocument('nowhere/unknown.xyz', 'unknown.xyz'), /不支持的文件类型/)
})

test('一级标题过短时回退到文件名作为文档名', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-title-'))
  try {
    const file = path.join(dir, '6.残差连接.md')
    await writeFile(file, '# 问题\n\n为了理解更深度的语义，需要更多层。\n')
    const doc = await parseDocument(file, '6.残差连接.md')
    assert.equal(doc.docTitle, '6.残差连接')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('正常的一级标题仍然作为文档名', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ragkb-title-'))
  try {
    const file = path.join(dir, '2.自注意力机制.md')
    await writeFile(file, '# 自注意力机制 Attention\n\n每个词都和整个上下文做关联。\n')
    const doc = await parseDocument(file, '2.自注意力机制.md')
    assert.equal(doc.docTitle, '自注意力机制 Attention')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
