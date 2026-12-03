#!/usr/bin/env node
/**
 * 命令行入口。
 *
 *   npm run ingest -- [目录] [--force]   解析文档并构建索引
 *   npm run ask -- "问题" [--top 6]      命令行问答
 *   npm run serve                        启动网页服务
 *   npm run stats                        查看索引统计
 *   npm run eval                         跑一份小型评测
 *
 * 参数解析刻意手写：需求就是"位置参数 + 几个 --flag"，引入 commander 反而多一层
 * 依赖，而且这几十行正好可以说明参数是怎么进到业务里的。
 */

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PROJECT_ROOT, loadConfig, validate } from './config.ts'
import type { AppConfig, RetrieverKind } from './config.ts'
import { createRuntime } from './runtime.ts'
import type { Runtime } from './runtime.ts'
import { ingest } from './ingest/indexer.ts'
import { createEmbedder } from './llm/embedder.ts'
import { createClient } from './llm/client.ts'
import { VectorIndex } from './store/vector-index.ts'
import { createApp } from './server/app.ts'
import { log, setLogLevel } from './util/log.ts'
import { truncate } from './util/text.ts'
import { McpRegistry } from './mcp/registry.ts'

/**
 * 已创建的运行时。
 *
 * 命令结束时必须关掉 MCP 连接：stdio 传输背后是活着的子进程，
 * 不关的话 Node 事件循环永远有句柄，CLI 会"答完了却不退出"。
 */
const activeRuntimes: Runtime[] = []

async function createTrackedRuntime(config: AppConfig): Promise<Runtime> {
  const runtime = await createRuntime(config)
  activeRuntimes.push(runtime)
  return runtime
}

/** 关闭所有 MCP 连接。 */
async function closeAllRuntimes(): Promise<void> {
  await Promise.all(
    activeRuntimes.map(async (runtime) => {
      try {
        await runtime.mcp.close()
      } catch (error) {
        log.debug(`关闭 MCP 连接失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }),
  )
  activeRuntimes.length = 0
}

interface ParsedArgs {
  command: string
  positional: string[]
  flags: Map<string, string | true>
}

/** 解析 argv：`--flag`、`--flag value`、位置参数。 */
function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command = 'help', ...rest] = argv
  const positional: string[] = []
  const flags = new Map<string, string | true>()

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (token === undefined) continue
    if (token.startsWith('--')) {
      const next = rest[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(token.slice(2), next)
        i++
      } else {
        flags.set(token.slice(2), true)
      }
      continue
    }
    positional.push(token)
  }

  return { command, positional, flags }
}

function flagValue(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name)
  return typeof value === 'string' ? value : undefined
}

/**
 * 允许命令行临时覆盖检索后端，便于"同一批问题分别跑本地与云端"做对照。
 *
 * @param config 已加载的配置
 * @param args 命令行参数
 * @returns 覆盖后的配置（未指定时原样返回）
 */
function overrideRetriever(config: AppConfig, args: ParsedArgs): AppConfig {
  const value = flagValue(args, 'retriever')
  if (value === undefined) return config
  if (value !== 'local' && value !== 'bailian') {
    throw new Error(`--retriever 只能是 local 或 bailian，当前是 ${value}`)
  }
  const next: AppConfig = { ...config, retriever: value as RetrieverKind }
  validate(next)
  return next
}

const HELP = `用法（在项目根目录执行，即 package.json 所在目录）：

  npm run ingest -- [目录] [--force]
      解析 data/docs 下的文档并构建索引；--force 忽略文件哈希全量重切。
  npm run ask -- "你的问题" [--top 6] [--retriever local|bailian] [--json] [--context]
      命令行提问；--retriever 可临时切换检索后端，用来对比本地索引与云端知识库。
  npm run serve [--port 7801] [--retriever local|bailian]
      启动网页服务（默认 http://127.0.0.1:7801）。
  npm run stats
      查看索引统计信息。
  npm run eval [--retriever local|bailian] [--set 评测集路径]
      用 data/eval/questions.json 里的小评测集跑一遍召回与引用统计。
  npm run compare
      同一批问题分别走本地索引与百炼云端知识库，并排对比并写入 data/eval/report.json。
  npm run chat -- ["第一句话"] [--session <id>] [--yes]
      多轮对话（带会话记忆）；不带问题时进入交互模式，支持 /new、/memory、/exit。
      --yes 表示允许写操作（不确认）；不复确认时写操作会被拒绝。
  npm run sessions
      列出已保存的会话与记忆规模。
  npm run memory [-- --prune-orphans] [-- --clear]
      记忆库统计；--prune-orphans 清理已删除会话留下的孤儿条目，--clear 清空整个记忆库。
  npm run mcp [-- --call 工具名 --args '{"query":"..."}']
      列出 MCP 服务器与工具；带 --call 时顺手调一次工具验活。

配置来源：项目根目录 .env（参考 .env.example）。`

/** ingest 子命令。 */
async function runIngest(args: ParsedArgs): Promise<void> {
  const config = loadConfig()
  setLogLevel(config.logLevel)

  const docsDir = args.positional[0] ? path.resolve(process.cwd(), args.positional[0]) : config.docsDir
  const force = args.flags.get('force') === true

  const client = config.provider === 'dashscope' ? createClient(config) : undefined
  const embedder = createEmbedder(config, client)

  console.log(`\n📚 知识库目录：${docsDir}`)
  console.log(`📦 索引目录：  ${config.indexDir}`)
  console.log(`🧠 向量模型：  ${embedder.model}（${embedder.dim} 维，${config.embedBatch} 条/批）`)
  console.log(`✂️  切块参数：  ${config.chunking.maxChars} 字/块，重叠 ${config.chunking.overlapChars}\n`)

  const report = await ingest({
    docsDir,
    indexDir: config.indexDir,
    chunking: config.chunking,
    embedder,
    force,
    onEvent: (event) => {
      if (event.type === 'doc') {
        const mark = event.status === 'added' ? '＋' : event.status === 'updated' ? '↻' : event.status === 'failed' ? '✗' : '·'
        console.log(`  ${mark} ${event.sourcePath}（${event.chunks} 段）`)
      } else if (event.type === 'embedding') {
        console.log(`  ↑ 需要向量化的去重文本：${event.texts} 条`)
      }
    },
  })

  console.log('\n—— 入库完成 ——')
  console.log(`  文档：新增 ${report.added.length} / 更新 ${report.updated.length} / 未变 ${report.unchanged.length} / 删除 ${report.removed.length}`)
  console.log(`  片段：共 ${report.chunks} 段，复用向量 ${report.chunksReused} 段，新向量化 ${report.chunksEmbedded} 段`)
  if (report.uniqueTextsEmbedded > 0) {
    console.log(`  请求：${report.embeddingRequests} 次，消耗 ${report.embeddingTokens} tokens`)
  }
  console.log(`  耗时：${(report.durationMs / 1000).toFixed(1)}s`)

  if (report.failed.length > 0) {
    console.log('\n⚠️  以下文档解析失败：')
    for (const item of report.failed) console.log(`   - ${item.sourcePath}：${item.error}`)
  }
  if (report.warnings.length > 0) {
    console.log('\n⚠️  告警：')
    for (const warning of report.warnings) console.log(`   - ${warning}`)
  }
  console.log('')
}

/** ask 子命令。 */
async function runAsk(args: ParsedArgs): Promise<void> {
  const question = args.positional.join(' ').trim()
  if (question.length === 0) {
    console.error('请提供问题，例如：npm run ask -- "部署需要哪些环境变量？"')
    process.exitCode = 1
    return
  }

  const config = overrideRetriever(loadConfig(), args)
  setLogLevel(flagValue(args, 'log') === 'debug' ? 'debug' : 'warn')
  const runtime = await createTrackedRuntime(config)

  const topK = flagValue(args, 'top') ? Number(flagValue(args, 'top')) : undefined
  const result = await runtime.answers.ask(question, { topK })

  if (args.flags.get('json') === true) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.log(`\n❓ ${result.question}\n`)
  console.log(result.answer)
  console.log(`\n—— 引用 ${result.stats.cited} 条 / 召回 ${result.stats.retrieved} 段 / 耗时 ${(result.stats.latencyMs / 1000).toFixed(1)}s ——`)

  if (result.references.length > 0) {
    result.references.forEach((reference) => {
      console.log(`\n[${reference.index}] ${reference.docTitle} ｜ ${reference.locatorLabel} ｜ ${reference.scoreLabel}`)
      console.log(`    ${reference.snippet}`)
    })
  }

  if (result.warnings.length > 0) {
    console.log('\n⚠️  告警：')
    for (const warning of result.warnings) console.log(`   - ${warning}`)
  }

  if (args.flags.get('context') === true && runtime.index) {
    console.log('\n—— 送给模型的片段 ——')
    for (const item of result.retrieved) {
      console.log(`\n[${item.cited ? '引用' : '未引用'}] ${item.docTitle} ｜ ${item.locatorLabel}`)
      console.log(`    ${item.snippet}`)
    }
  }
  console.log('')
}

/** serve 子命令。 */
async function runServe(args: ParsedArgs): Promise<void> {
  const config = overrideRetriever(loadConfig(), args)
  setLogLevel(config.logLevel)
  const port = flagValue(args, 'port') ? Number(flagValue(args, 'port')) : config.port

  const runtime = await createTrackedRuntime(config)
  const app = createApp(runtime)

  const server = app.listen(port, '127.0.0.1', () => {
    log.info(`服务已启动：http://127.0.0.1:${port}`)
    log.info(`检索器：${runtime.retriever.name} ｜ 生成模型：${runtime.chat.model}`)
    if (runtime.index) {
      const stats = runtime.index.stats()
      log.info(`索引：${stats.docs} 篇文档 / ${stats.chunks} 段 / ${stats.dim} 维`)
    }
  })

  // 端口占用是很常见的第一次运行问题，给一句能照着做的提示，而不是堆栈
  server.on('error', (error: Error) => {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EADDRINUSE') {
      const suggestion = port < 65535 ? port + 1 : port - 1
      log.error(`端口 ${port} 已被占用。换个端口：npm run serve -- --port ${suggestion}`)
      log.error(`或者先关掉占用它的进程：netstat -ano | findstr :${port}`)
    } else {
      log.error(`服务启动失败：${error.message}`)
    }
    process.exitCode = 1
    void closeAllRuntimes().finally(() => process.exit(1))
  })

  // 必须挂起等待退出信号：如果这里直接 return，main() 的 finally 会立刻关闭 MCP 连接，
  // 而 HTTP 服务还活着——表现就是"启动日志显示已连接，但调用工具时报找不到服务器"。
  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      log.info('正在关闭服务…')
      void closeAllRuntimes().finally(() => {
        server.close(() => resolve())
      })
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })
}

/** stats 子命令。 */
/**
 * memory 子命令：查看记忆规模，清理孤儿条目或清空记忆库。
 *
 * 孤儿 = 所属会话文件已被删除、但记忆条目还留在索引里的数据。
 * 删除会话时现在会同步清理，这个命令用来收拾历史遗留。
 */
async function runMemory(args: ParsedArgs): Promise<void> {
  const config = loadConfig()
  setLogLevel('warn')
  const runtime = await createTrackedRuntime(config)

  const sessions = await runtime.sessions.list()
  const sessionIds = new Set(sessions.map((session) => session.id))
  const entries = runtime.memory.all()
  const orphans = entries.filter((entry) => !sessionIds.has(entry.sessionId))
  const touched = new Set(entries.map((entry) => entry.sessionId))

  console.log('\n—— 记忆库 ——')
  console.log(`  条目：${entries.length} 条（来自 ${touched.size} 个会话）`)
  console.log(`  会话文件：${sessions.length} 个`)
  console.log(`  孤儿：${orphans.length} 条（来自 ${new Set(orphans.map((entry) => entry.sessionId)).size} 个已删除的会话）`)

  if (args.flags.get('prune-orphans') === true) {
    const removed = await runtime.memory.pruneOrphans(sessionIds)
    console.log(`\n已清理孤儿记忆：${removed} 条，剩余 ${runtime.memory.size} 条`)
  }

  if (args.flags.get('clear') === true) {
    const removed = await runtime.memory.removeWhere(() => true)
    console.log(`\n已清空记忆库：删除 ${removed} 条`)
  }

  console.log('')
}

async function runStats(args: ParsedArgs): Promise<void> {  const config = loadConfig()
  setLogLevel('warn')
  const dir = flagValue(args, 'dir') ?? config.indexDir
  const index = await VectorIndex.load(dir)
  if (!index) {
    console.log(`索引不存在：${dir}\n请先执行 npm run ingest。`)
    process.exitCode = 1
    return
  }
  const stats = index.stats()
  console.log('\n—— 索引统计 ——')
  console.log(`  文档：${stats.docs} 篇`)
  console.log(`  片段：${stats.chunks} 段`)
  console.log(`  向量：${stats.embeddingModel}（${stats.dim} 维）`)
  console.log(`  切块：${stats.chunking?.maxChars} 字/块，重叠 ${stats.chunking?.overlapChars}`)
  console.log(`  建库：${stats.createdAt}`)
  console.log('\n  文档列表：')
  for (const doc of index.manifest.docs) {
    console.log(`   - ${doc.docTitle}（${doc.sourcePath}）${doc.chunkCount} 段`)
  }
  console.log('')
}

interface EvalCase {
  question: string
  /** 命中判定关键词：检索结果的标题或片段里出现任意一个就算召回成功 */
  expect?: string[]
}

/** 读取评测集；默认 data/eval/questions.json。 */
async function loadEvalCases(args: ParsedArgs): Promise<{ file: string; cases: EvalCase[] }> {
  const file = flagValue(args, 'set') ?? path.join(PROJECT_ROOT, 'data', 'eval', 'questions.json')
  const cases = JSON.parse(await readFile(file, 'utf8')) as EvalCase[]
  return { file, cases }
}

/** eval 子命令：一份最小可用的小评测，用来量化"改完之后是变好还是变差"。 */
async function runEval(args: ParsedArgs): Promise<void> {
  const config = overrideRetriever(loadConfig(), args)
  setLogLevel('warn')

  let file: string
  let cases: EvalCase[]
  try {
    ; ({ file, cases } = await loadEvalCases(args))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`读取评测集失败：${message}`)
    process.exitCode = 1
    return
  }

  const runtime = await createTrackedRuntime(config)
  let hit = 0
  let cited = 0
  let totalLatency = 0

  console.log(`\n评测集：${cases.length} 个问题（${file}）\n`)
  for (const testCase of cases) {
    const result = await runtime.answers.ask(testCase.question)
    const haystack = result.retrieved
      .map((item) => `${item.docTitle} ${item.snippet}`)
      .join('\n')
      .toLowerCase()
    const expected = testCase.expect ?? []
    const isHit = expected.length === 0 ? result.retrieved.length > 0 : expected.some((keyword) => haystack.includes(keyword.toLowerCase()))
    if (isHit) hit++
    if (result.references.length > 0) cited++
    totalLatency += result.stats.latencyMs

    console.log(`${isHit ? '✓' : '✗'} ${testCase.question}`)
    console.log(`   召回 ${result.stats.retrieved} 段，引用 ${result.references.length} 条，${(result.stats.latencyMs / 1000).toFixed(1)}s`)
    if (!isHit && expected.length > 0) console.log(`   ↳ 未命中期望关键词：${expected.join(' / ')}`)
  }

  const total = cases.length || 1
  console.log('\n—— 汇总 ——')
  console.log(`  召回命中率：${hit}/${cases.length}（${((hit / total) * 100).toFixed(0)}%）`)
  console.log(`  有引用比例：${cited}/${cases.length}（${((cited / total) * 100).toFixed(0)}%）`)
  console.log(`  平均耗时：  ${(totalLatency / total / 1000).toFixed(2)}s\n`)
}

interface CompareSide {
  topDoc: string
  /** 原始来源：本地是相对路径，云端是文档名。用于判断"是不是同一篇" */
  sourcePath: string
  locator: string
  refs: number
  retrieved: number
  latencyMs: number
  answer: string
  warnings: string[]
}

/** 去掉目录和文档扩展名，得到可用于跨后端比较的标识。
 *
 * 只剥已知扩展名：文件名里本来就可能有小数点（如 `4.位置编码`），
 * 按"最后一个点后缀"删会把它们削成 `4`。
 */
function docStem(sourcePath: string): string {
  const base = sourcePath.split('/').pop() ?? sourcePath
  return base.replace(/\.(md|markdown|pdf|docx|txt|html?)$/i, '').toLowerCase()
}

/**
 * compare 子命令：同一批问题分别走本地索引与百炼云端知识库，并排看差异。
 *
 * 这是"对照"的入口：只有同一批语料、同一批问题，两个后端的差异才有意义。
 */
async function runCompare(args: ParsedArgs): Promise<void> {
  const base = loadConfig()
  setLogLevel('warn')
  const { file, cases } = await loadEvalCases(args)

  const localConfig: AppConfig = { ...base, retriever: 'local' }
  const cloudConfig: AppConfig = { ...base, retriever: 'bailian' }
  validate(cloudConfig)

  const localRuntime = await createTrackedRuntime(localConfig)
  const cloudRuntime = await createTrackedRuntime(cloudConfig)

  const askOnce = async (runtime: Runtime, question: string): Promise<CompareSide> => {
    const result = await runtime.answers.ask(question)
    const top = result.references[0]
    return {
      topDoc: top?.docTitle ?? '（无引用）',
      sourcePath: top?.sourcePath ?? '',
      locator: top?.locatorLabel ?? '',
      refs: result.references.length,
      retrieved: result.retrieved.length,
      latencyMs: result.stats.latencyMs,
      answer: result.answer,
      warnings: result.warnings,
    }
  }

  console.log(`\n对照集：${cases.length} 个问题（${file}）\n`)

  const rows: Array<{ question: string; local: CompareSide; cloud: CompareSide }> = []
  let sameTop = 0
  let localRefs = 0
  let cloudRefs = 0
  let localMs = 0
  let cloudMs = 0

  for (const [index, testCase] of cases.entries()) {
    const local = await askOnce(localRuntime, testCase.question)
    const cloud = await askOnce(cloudRuntime, testCase.question)
    rows.push({ question: testCase.question, local, cloud })

    if (docStem(local.sourcePath) === docStem(cloud.sourcePath)) sameTop++
    localRefs += local.refs
    cloudRefs += cloud.refs
    localMs += local.latencyMs
    cloudMs += cloud.latencyMs

    console.log(`${index + 1}) ${testCase.question}`)
    console.log(`   本地  ${(local.latencyMs / 1000).toFixed(1)}s | ${local.refs} 条引用 | ${local.topDoc}${local.locator ? ` · ${local.locator}` : ''}`)
    console.log(`   云端  ${(cloud.latencyMs / 1000).toFixed(1)}s | ${cloud.refs} 条引用 | ${cloud.topDoc}${cloud.locator ? ` · ${cloud.locator}` : ''}`)
    console.log('')
  }

  const total = cases.length || 1
  console.log('—— 汇总 ——')
  console.log(`  平均耗时：    本地 ${(localMs / total / 1000).toFixed(2)}s / 云端 ${(cloudMs / total / 1000).toFixed(2)}s`)
  console.log(`  平均引用条数：本地 ${(localRefs / total).toFixed(1)} / 云端 ${(cloudRefs / total).toFixed(1)}`)
  console.log(`  top-1 命中同一篇文档：${sameTop}/${cases.length}（按文件名比对，忽略标题差异）`)

  const reportFile = path.join(PROJECT_ROOT, 'data', 'eval', 'report.json')
  // JSON 本身不支持注释，所以把「指标说明」作为 legend 字段写进文件，
  // 这样 report.json 脱离 README 也能读懂；summary 是终端里打印的那三项汇总。
  const report = {
    generatedAt: new Date().toISOString(),
    dataset: file,
    summary: {
      questions: cases.length,
      avgLatencyMs: {
        local: Math.round(localMs / total),
        cloud: Math.round(cloudMs / total),
      },
      avgRefs: {
        local: Number((localRefs / total).toFixed(2)),
        cloud: Number((cloudRefs / total).toFixed(2)),
      },
      top1SameDoc: {
        matched: sameTop,
        total: cases.length,
        ratio: Number((sameTop / total).toFixed(3)),
      },
    },
    legend: {
      summary: {
        avgLatencyMs: '平均整题耗时（毫秒）= 检索 + 生成；两边生成模型相同时，差值主要反映检索链路',
        avgRefs: '平均引用条数 = 回答里真正标注 [n] 的条数，不是召回段数',
        top1SameDoc:
          'top-1 文档相同的题数 / 总题数；按 sourcePath 的文件名（去目录、去扩展名、小写）比对，只衡量一致性，不判断对错',
      },
      row: {
        question: '评测问题',
        'local.topDoc / cloud.topDoc': '排第一的文档标题：本地取 Markdown 标题，云端取 doc_name',
        'local.sourcePath / cloud.sourcePath': '是否同一篇的判定键：文件名去目录与扩展名，两边相等即算同一篇',
        'local.locator / cloud.locator': '片段定位：本地精确到行号，云端只有标题路径',
        'local.retrieved / cloud.retrieved': '召回并放入上下文的片段数',
        'local.refs / cloud.refs': '回答中实际引用的条数（引用编号经校验后保留）',
        'local.latencyMs / cloud.latencyMs': '整题耗时（毫秒），含检索与生成',
        'local.answer / cloud.answer': '完整回答，用于人工比对质量',
        'local.warnings / cloud.warnings': '缺引用、编号越界等告警，空数组表示没有',
      },
      caveats: [
        '样本小且为单次运行，耗时受网络抖动影响，不能当作基准性能',
        '两边都没有引用时 sourcePath 都是空串，会被算作“同一篇”（假阳性）',
        '云端文档名与本地文件名不一致时，同一篇也会算作“不同”（假阴性）',
      ],
    },
    rows,
  }
  await writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(`  完整回答与指标说明已写入：${reportFile}\n`)
}

/** chat 子命令：多轮对话（带会话记忆）。 */
async function runChat(args: ParsedArgs): Promise<void> {
  const config = loadConfig()
  setLogLevel(flagValue(args, 'log') === 'debug' ? 'debug' : 'warn')
  const runtime = await createTrackedRuntime(config)

  let sessionId = flagValue(args, 'session')
  const opening = args.positional.join(' ').trim()
  const allowAllWrites = args.flags.get('yes') === true

  /** 单轮模式下没法交互确认：显式 --yes 才允许写操作 */
  const confirmToolSingleTurn = async (request: { name: string; args: Record<string, unknown> }): Promise<boolean> => {
    if (allowAllWrites || !config.hostTools.confirmWrites) return true
    console.log(`⚠️  写操作 ${request.name} 需要确认，本次已拒绝（要允许请加 --yes）`)
    return false
  }

  const printTurn = (result: Awaited<ReturnType<typeof runtime.agent.ask>>): void => {
    if (result.skill !== undefined) {
      const parts = [`技能：${result.skill.name}`, result.skill.reason]
      if (result.skill.rewritten !== undefined && result.skill.rewritten !== result.question) {
        parts.push(`检索用「${result.skill.rewritten}」`)
      }
      if ((result.skill.expansions?.length ?? 0) > 0) parts.push(`扩展 ${result.skill.expansions?.length} 条`)
      console.log(`\n🧩 ${parts.join(' ｜ ')}`)
    }
    if (result.thinking !== undefined && result.thinking.length > 0) {
      console.log(`\n💭 思考过程（${result.thinking.length} 字）`)
      for (const line of result.thinking.split('\n')) console.log(`   ${line}`)
    }
    console.log(`\n助理：${result.answer}\n`)
    const memory = result.memory
    console.log(
      `—— 引用 ${result.stats.cited} 条 / 上下文 ${result.stats.retrieved} 段 / ${(
        result.stats.latencyMs / 1000
      ).toFixed(1)}s ——`,
    )
    if (memory) {
      const parts = [
        `摘要 ${memory.summary.length} 字`,
        `召回记忆 ${memory.retrieved.length} 条`,
        `本轮压缩 ${memory.compressedThisTurn} 条`,
        `最近保留 ${memory.recentTurns} 条`,
        `历史 token≈${memory.contextTokens}`,
      ]
      console.log(`记忆：${parts.join(' · ')}`)
    }
    for (const reference of result.references) {
      const tag = reference.kind === 'memory' ? '历史对话' : '知识库'
      console.log(`[${reference.index}] ${tag} · ${reference.docTitle} ｜ ${reference.locatorLabel}`)
    }
    if (result.note !== undefined) {
      console.log(
        result.note.ok
          ? `📝 已保存笔记「${result.note.term}」（知识库没有相关资料，按技能要求补全）`
          : `📝 笔记「${result.note.term}」未保存：${result.note.error ?? '用户拒绝'}`,
      )
    }
    if (result.toolCalls && result.toolCalls.length > 0) {
      console.log('工具调用：')
      for (const call of result.toolCalls) {
        const [server, toolName] = call.name.includes('__') ? call.name.split('__') : ['', call.name]
        const label = server ? `MCP · ${server} · ${toolName}` : `内置 · ${call.name}`
        const status = call.ok ? '✓' : '✗'
        console.log(`  ${status} ${label}(${JSON.stringify(call.args)}) ${call.durationMs}ms → ${call.preview}`)
      }
    }
    if (result.warnings.length > 0) {
      for (const warning of result.warnings) console.log(`⚠️  ${warning}`)
    }
    console.log('')
  }

  if (opening.length > 0) {
    const result = await runtime.agent.ask(sessionId, opening, { confirmTool: confirmToolSingleTurn })
    printTurn(result)
    console.log(`会话 id：${result.sessionId}`)
    console.log(`继续对话：npm run chat -- "你的下一句" --session ${result.sessionId}\n`)
    return
  }

  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  console.log('对话模式：输入问题开始；/new 新建会话，/memory 查看记忆，/exit 退出。\n')

  try {
    for (; ;) {
      let raw: string
      try {
        raw = await rl.question('你：')
      } catch {
        // stdin 关闭（例如被管道喂入后到达 EOF）：正常结束交互，不要空转
        break
      }
      const line = raw.trim()
      if (line.length === 0) continue
      if (line === '/exit' || line === '/quit') break
      if (line === '/new') {
        sessionId = undefined
        console.log('（已切换到新会话）\n')
        continue
      }
      if (line === '/memory') {
        const sessions = await runtime.sessions.list()
        console.log(`\n会话 ${sessions.length} 个，记忆 ${runtime.memory.size} 条（作用域：${config.agent.memoryScope}）`)
        for (const item of sessions.slice(0, 10)) {
          console.log(` - ${item.id} ｜ ${item.title} ｜ ${item.turnCount} 条消息${item.hasSummary ? ' ｜ 已压缩' : ''}`)
        }
        console.log('')
        continue
      }

      const result = await runtime.agent.ask(sessionId, line, {
        confirmTool: async (request) => {
          if (allowAllWrites || !config.hostTools.confirmWrites) return true
          const preview = JSON.stringify(request.args).slice(0, 120)
          const answer = await rl.question(`⚠️  写操作 ${request.name}(${preview})，允许吗？(y/N) `)
          return /^y(es)?$/i.test(answer.trim())
        },
      })
      sessionId = result.sessionId
      printTurn(result)
    }
  } finally {
    rl.close()
  }
}

/** sessions 子命令：列出已保存的会话。 */
async function runSessions(args: ParsedArgs): Promise<void> {
  const config = loadConfig()
  setLogLevel('warn')
  const runtime = await createTrackedRuntime(config)
  const sessions = await runtime.sessions.list()

  console.log(`\n会话目录：${config.agent.sessionDir}`)
  console.log(`记忆条数：${runtime.memory.size}（作用域：${config.agent.memoryScope}）\n`)
  if (sessions.length === 0) {
    console.log('还没有会话。执行 npm run chat 开始一段对话。\n')
    return
  }
  for (const item of sessions) {
    console.log(`${item.id} ｜ ${item.title} ｜ ${item.turnCount} 条消息${item.hasSummary ? ' ｜ 已压缩' : ''} ｜ ${item.updatedAt}`)
  }
  console.log('')
}

/** mcp 子命令：列出 MCP 服务器与工具，可顺手调一次工具验活。 */
async function runMcp(args: ParsedArgs): Promise<void> {
  const config = loadConfig()
  setLogLevel(flagValue(args, 'log') === 'debug' ? 'debug' : 'warn')
  console.log(`\nMCP 配置：${config.mcp.configPath}`)

  if (!config.mcp.enabled) {
    console.log('MCP_ENABLED=false，当前没有启用外部工具。\n')
    return
  }

  const registry = await McpRegistry.load(config.mcp.configPath, PROJECT_ROOT)
  try {
    if (registry.status.length === 0) {
      console.log('配置里没有任何服务器。\n')
      return
    }

    for (const server of registry.status) {
      const mark = server.status === 'connected' ? '✓' : server.status === 'disabled' ? '·' : '✗'
      console.log(`\n${mark} ${server.name}（${server.transport}）${server.status}${server.version ? ` v${server.version}` : ''}`)
      if (server.error) console.log(`   错误：${server.error}`)
      for (const tool of server.tools) {
        console.log(`   - ${tool.qualifiedName}：${truncate(tool.description, 70)}`)
      }
      if (server.resources.length > 0) console.log(`   - 数据源 ${server.resources.length} 个`)
    }

    if (registry.tools.length === 0) {
      console.log('\n没有可用工具：检查 mcp.json 里的命令是否安装（uvx / npx），以及密钥是否配好。')
    }

    const call = flagValue(args, 'call')
    if (call !== undefined) {
      const rawArgs = flagValue(args, 'args') ?? '{}'
      let parsedArgs: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(rawArgs)
        parsedArgs = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        console.error(`--args 不是合法 JSON：${rawArgs}`)
        process.exitCode = 1
        return
      }

      console.log(`\n调用 ${call} …`)
      const started = Date.now()
      const outcome = await registry.call(call, parsedArgs)
      console.log(`${outcome.ok ? '✓ 成功' : '✗ 失败'}（${Date.now() - started}ms）`)
      console.log(truncate(outcome.text, 2000))
    }
  } finally {
    await registry.close()
  }
  console.log('')
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))

  switch (args.command) {
    case 'ingest':
      await runIngest(args)
      break
    case 'ask':
      await runAsk(args)
      break
    case 'serve':
      await runServe(args)
      break
    case 'stats':
      await runStats(args)
      break
    case 'eval':
      await runEval(args)
      break
    case 'compare':
      await runCompare(args)
      break
    case 'chat':
      await runChat(args)
      break
    case 'sessions':
      await runSessions(args)
      break
    case 'memory':
      await runMemory(args)
      break
    case 'mcp':
      await runMcp(args)
      break
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP)
      break
    default:
      console.error(`未知命令：${args.command}\n`)
      console.log(HELP)
      process.exitCode = 1
  }
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`\n✗ ${message}\n`)
    process.exitCode = 1
  })
  .finally(async () => {
    await closeAllRuntimes()
  })
