# 码忆 CodeMem 项目说明

| 项 | 内容 |
| --- | --- |
| 文档版本 | v1.0 |
| 日期 | 2026-12-03 |
| 对应代码 | `main` 分支（本文随代码一起更新） |
| 仓库 | https://github.com/GR07/code-mem |
| 读者 | 接手本项目的工程师、技术评审人 |

---

## 1. 项目概述

### 1.1 一句话定位

码忆 CodeMem 是一个**可解释的** RAG 知识库问答与个人助理：本地文档解析 → 切块 → 向量化入库 → 混合检索 → 带 `[n]` 引用的答案；在此之上用「滚动摘要 + 向量召回」管理多轮对话记忆，再通过 MCP 接入外部工具、通过技能包按场景动态加载提示词与检索策略。

### 1.2 要解决的问题

| 问题 | 常见做法的问题 | 本项目的做法 |
| --- | --- | --- |
| 文档问答答非所问 | 按字符硬切，块横跨章节或页 | 先按「章节 + 页」分组，再句级滑窗 + 重叠 |
| 引用不可信 | 让模型自己数「第几段」，数错也读起来很合理 | 编号由程序写入提示词，服务端校验、重编号、映射回原文片段 |
| 术语 / 错误码检索不到 | 纯向量召回漏精确词 | 向量 + BM25 双路召回，RRF 融合（只看名次，规避分数量纲不同） |
| 多轮对话越聊越贵、又容易忘事 | 只留最近 N 轮，或只做摘要 | 滚动摘要 + 最近窗口 + 被压缩内容进向量库按需召回 |
| 能力扩展成本高 | 每个工具写一套适配 | MCP 动态发现工具与数据源；宿主工具统一 `defineTool` + JSON Schema 校验 |

### 1.3 交付内容

| 交付物 | 位置 | 规模 |
| --- | --- | --- |
| 源码 | `src/` | 55 个 TypeScript 文件，约 7485 行 |
| 测试 | `tests/` | 16 个测试文件 + 1 个 PDF 夹具帮助模块，共 112 个用例；约 2630 行 |
| 网页 | `public/` | 3 个文件（原生 JS，无构建） |
| 知识库示例 | `data/docs/` | 17 篇 NLP / Transformer 笔记，入库 87 段 |
| 评测集 | `data/eval/questions.json` | 9 个问题（带期望关键词） |
| 配置模板 | `.env.example` | 全部环境变量与默认值 |
| 文档 | `README.md` | 本文（项目说明 / 评审交接） |

---

## 2. 范围与边界

### 2.1 本期已实现

| 能力 | 落地位置 |
| --- | --- |
| 文档解析（md / txt / html / pdf / docx），保留页码、章节路径、行号 | `src/parse/` |
| 切块与增量入库（文档级 / 片段级 / 请求级三层复用） | `src/ingest/` |
| 向量化（百炼 `text-embedding-v4`，1024 维，10 条/批）与本地向量库 | `src/llm/embedder.ts`、`src/store/vector-index.ts` |
| 混合检索（向量 + BM25 + RRF，可选 LLM 重排） | `src/retrieve/` |
| 引用溯源（编号 → 校验 → 重编号 → 映射） | `src/answer/` |
| 多轮会话与记忆（滚动摘要、最近窗口、记忆向量库） | `src/memory/`、`src/agent/` |
| MCP 客户端（stdio / inprocess 两种传输，动态发现工具与数据源） | `src/mcp/`、`mcp-servers/` |
| 宿主工具（定义、参数校验、执行、写操作确认） | `src/tools/` |
| 技能包（frontmatter 声明 + 意图路由 + 查询改写 / 重排开关） | `src/skills/`、`skills/` |
| Web 界面（SSE 流式、可点击引用、记忆面板、思考过程折叠） | `src/server/app.ts`、`public/` |
| 双后端对照（本地自建索引 vs 百炼云端知识库）与评测 | `src/retrieve/bailian-retriever.ts`、`src/cli.ts` |

### 2.2 本期明确不做（非目标）

- **不做多租户与权限过滤**：所有入库文档对所有人可见。
- **不做分布式与多实例**：索引全量加载进内存，单进程运行。
- **不接 OCR**：扫描版 PDF 抽不出文字。
- **不做前端框架与构建链**：`public/` 是原生 JS，直接由 Express 静态托管。
- **不做 ANN 索引**：几千到几万片段用暴力余弦，够快且可解释。

> 这些边界是有意为之，不是未完成：每一项的替代路径都写在第 11、13 节。

---

## 3. 技术选型与运行环境

### 3.1 技术栈

| 层 | 选择 | 说明 |
| --- | --- | --- |
| 运行时 | Node.js ≥ 24 | 直接运行 `.ts`，靠原生类型擦除，**没有编译步骤** |
| 语言 | TypeScript（strict） | `npm run typecheck` = `tsc --noEmit` |
| 生成模型 | 百炼 `qwen-plus` 或 DeepSeek `deepseek-chat` | 走 OpenAI 兼容协议，换端点即可；模板默认 `deepseek-chat` |
| 向量模型 | 百炼 `text-embedding-v4`，1024 维 | 建库后不可随意更换，否则必须重建索引 |
| 向量库 | 自建三文件（`manifest.json` + `chunks.jsonl` + `vectors.f32`） | 暴力余弦检索，可被 git、肉眼与脚本检查 |
| Web | Express + SSE + 原生 JS | 无打包、无框架 |
| 第三方依赖 | `openai`、`express`、`cheerio`、`mammoth`、`unpdf` | 运行时依赖仅 5 个 |
| 测试 | `node --test`（内置 test runner） | 不引入 Jest / Vitest |

### 3.2 代码规模

| 目录 | 文件数 | 行数 |
| --- | --- | --- |
| `src/` | 55 个 `.ts` | 约 7485 |
| `tests/` | 17 个 `.ts`（含 1 个夹具模块） | 约 2630 |
| `public/` | 3 个（html / css / js） | — |

### 3.3 环境要求

- Node.js ≥ 24（`package.json` 的 `engines` 已约束）。
- 一把百炼 API Key（向量化 + 云端检索）；一把 DeepSeek Key（生成 + 联网搜索）。两者可分开计费、互不干扰。
- 没有 Key 也能跑：`RAG_PROVIDER=mock` 用确定性哈希向量与模板回答跑通全流程，仅用于演示与自动化测试。

---

## 4. 运行方式

最短路径：

```powershell
git clone git@github.com:GR07/code-mem.git
cd code-mem

npm install
Copy-Item .env.example .env      # 填 DASHSCOPE_API_KEY、DEEPSEEK_API_KEY；
                                 # 走云端检索还要 BAILIAN_WORKSPACE_ID、BAILIAN_INDEX_ID

npm run ingest                   # 建本地索引（RAG_RETRIEVER=local 时必做）
npm run mcp                      # 列出 MCP 服务器与工具（验活，不是常驻进程）
npm run serve -- --retriever local      # 本地索引 → http://127.0.0.1:7801
npm run serve -- --retriever bailian    # 云端百炼知识库 → 同一端口
```

两个容易踩的点：

1. `.env.example` 里 `RAG_RETRIEVER=bailian`，所以**不带 `--retriever` 时默认走云端**，此时不需要 `.rag-index`；想默认走本地要显式改配置。
2. `npm run compare` **必须有 `.rag-index`**，且会真实调用百炼 embedding（问题向量化按 token 计费）。

---

## 5. 目录结构

```
code-mem/
├── src/                          55 个 TS 文件，约 7500 行
│   ├── cli.ts                    命令行入口：ingest / ask / chat / sessions / serve / stats / eval / compare / memory / mcp
│   ├── config.ts                 环境变量解析与校验（非法配置直接报错）
│   ├── runtime.ts                装配：配置 → 模型 → 索引 → 检索器 → 问答服务 → 助理
│   ├── types.ts                  全流程共享的领域类型
│   ├── parse/                    md / txt / html / pdf / docx，统一产出「文本块 + 定位」
│   │   ├── index.ts              按扩展名分发
│   │   ├── common.ts             块类型与清洗工具
│   │   ├── markdown.ts           标题栈与代码围栏
│   │   ├── text.ts               行号定位
│   │   ├── html.ts               表格保留、噪声清理
│   │   ├── pdf.ts                分页；扫描件抽不出文字时告警
│   │   └── docx.ts               Word 复用 HTML 解析器
│   ├── ingest/
│   │   ├── chunker.ts            按章节 + 页分组，句子级滑窗 + 重叠
│   │   └── indexer.ts            增量入库流水线（文档 / 片段 / 请求三层复用）
│   ├── llm/
│   │   ├── client.ts             OpenAI 兼容客户端
│   │   ├── embedder.ts           向量化（含离线 mock 实现）
│   │   └── chat.ts               生成（含离线 mock 实现）
│   ├── store/vector-index.ts     本地向量库：manifest + chunks.jsonl + vectors.f32
│   ├── retrieve/
│   │   ├── types.ts              Retriever 接口与检索结果类型
│   │   ├── bm25.ts               BM25 + 中文分词
│   │   ├── fusion.ts             RRF 融合
│   │   ├── rerank.ts             LLM 重排（可选）
│   │   ├── local-retriever.ts    本地检索器：向量 + BM25
│   │   ├── bailian-retriever.ts  百炼云端知识库（对照用）
│   │   └── index.ts              按配置选择后端
│   ├── answer/
│   │   ├── prompt.ts             单轮问答提示词（编号由程序写入）
│   │   ├── citations.ts          引用解析、校验、重编号、映射
│   │   └── answerer.ts           单轮问答服务（流式 + 非流式）
│   ├── memory/
│   │   ├── types.ts              会话 / 消息 / 记忆条目类型
│   │   ├── session-store.ts      会话持久化（一个会话一个 JSON）
│   │   ├── memory-index.ts       记忆向量库（复用 VectorIndex）
│   │   └── compressor.ts         超预算时把旧消息压成滚动摘要
│   ├── agent/
│   │   ├── agent-context.ts      摘要 + 记忆 + 资料统一编号，组装上下文
│   │   ├── agent.ts              个人助理：压缩 → 召回 → 生成 → 引用 → 写回
│   │   └── tool-loop.ts          模型 → 工具 → 模型的调用循环（轮数与长度护栏）
│   ├── mcp/
│   │   ├── protocol.ts           MCP 协议类型与 JSON-RPC 消息
│   │   ├── transport.ts          stdio / inprocess 两种传输
│   │   ├── client.ts             握手、动态发现、工具与资源调用
│   │   └── registry.ts           多服务器聚合、命名空间、失败隔离
│   ├── tools/
│   │   ├── types.ts              defineTool：宿主工具的定义形状
│   │   ├── validate.ts           JSON Schema 参数校验（错误可回传模型）
│   │   ├── builtin.ts            内置工具：读文件 / 列笔记 / 写笔记
│   │   └── toolbox.ts            宿主工具与 MCP 工具合并、校验后分发
│   ├── skills/
│   │   ├── types.ts              技能定义（检索开关、工具白名单、正文）
│   │   ├── loader.ts             skills/*.md 的 frontmatter 解析与加载
│   │   ├── router.ts             意图路由（关键词 / LLM）
│   │   ├── rewrite.ts            查询重写与扩展
│   │   └── note.ts               笔记标题提取（含启发式兜底）
│   ├── server/app.ts             Express 路由 + SSE（/api/ask、/api/chat/stream 等）
│   └── util/                     日志、文本、异步、文件、哈希、分词、JSON
├── skills/                       技能包（md + frontmatter）：retrieval-qa / web-search / ai-agent
├── mcp-servers/
│   ├── demo-tools.ts             内置演示 MCP 服务器（3 个工具 + 文档数据源）
│   └── deepseek-scout-node.ts    DeepSeek 搜索与抓取的 Node 版 MCP 服务器
├── mcp.json                      MCP 服务器配置（密钥用 ${VAR} 引用，不写明文）
├── public/                       网页（原生 JS，无构建）：index.html / app.js / style.css
├── data/
│   ├── docs/                     知识库文档（17 篇 NLP / Transformer 笔记，入库 87 段）
│   └── eval/questions.json       小评测集（9 题，带期望关键词）
├── tests/                        16 个测试文件 + 1 个夹具模块（112 个用例）
│   └── helpers/pdf.ts            现场构造两页 PDF，不把二进制塞进仓库
├── README.md                     本文
├── package.json                  npm 脚本与依赖（Node ≥ 24）
├── tsconfig.json                 类型检查配置（npm run typecheck）
├── .env.example                  环境变量模板（复制成 .env 后填 Key）
└── .gitignore                    排除 .env、索引、会话、npm 缓存
```

运行时生成、不入库：`.rag-index/`（向量索引）、`.agent-sessions/`（会话与记忆）、`.npm-cache/`（受限环境的 npm 缓存）、`data/eval/report.json`（`npm run compare` 的输出）。

---

## 6. 架构说明

### 6.1 分层与模块职责

| 层 | 模块 | 职责 |
| --- | --- | --- |
| 入口 | `cli.ts`、`server/app.ts` | 命令分发；HTTP 路由与 SSE |
| 装配 | `runtime.ts`、`config.ts`、`types.ts` | 配置解析校验 → 模型 → 索引 → 检索器 → 问答服务 → 助理 |
| 入库 | `parse/`、`ingest/chunker.ts`、`ingest/indexer.ts` | 解析出「文本块 + 定位」；按章节与页分组切块；增量写入索引 |
| 模型 | `llm/client.ts`、`llm/embedder.ts`、`llm/chat.ts` | OpenAI 兼容客户端；向量化与生成（均可离线 mock） |
| 存储 | `store/vector-index.ts`、`memory/session-store.ts`、`memory/memory-index.ts` | 三文件向量库；会话 JSON；记忆复用同一套向量库 |
| 检索 | `retrieve/` | BM25、向量召回、RRF 融合、LLM 重排、本地与云端两个实现 |
| 生成 | `answer/` | 提示词组装、引用解析校验重编号、流式与非流式问答 |
| 助理 | `agent/` | 压缩 → 召回记忆 → 检索文档 → 统一编号 → （工具循环）→ 生成 → 写回 |
| 工具 | `mcp/`、`tools/` | MCP 协议与传输、工具注册与命名空间、JSON Schema 校验、写确认 |
| 技能 | `skills/` | frontmatter 解析、意图路由（关键词 / LLM）、查询改写与扩展 |
| 横切 | `util/` | 日志、文本、异步、文件、分词、JSON |

### 6.2 入库链路

```
data/docs/*.{md,txt,html,pdf,docx}
        │  parse/                    文本块 + 页码 / 章节路径 / 行号
        ▼
   ParsedBlock[]
        │  ingest/chunker            按 headingPath + page 分组 → 句子级滑窗 + 重叠
        ▼
      Chunk[]                       文本、embedText、内容哈希、locator
        │  llm/embedder              批量向量化（≤10 条/批）
        ▼
   .rag-index/                      manifest.json + chunks.jsonl + vectors.f32
```

增量复用分三层：文件 sha1 未变则整篇跳过；片段文本哈希已存在则复用旧向量；同一批待向量化文本先去重。`manifest.chunkerVersion` 记录切块算法版本，改算法也会触发重建。

### 6.3 单轮问答链路

```
提问 ─┬→ 向量召回 top30 ─┐
      └→ BM25 召回 top30 ─┴→ RRF 融合 →（可选 LLM 重排）→ top K
                                   │
                                   ▼
                          answer/prompt：程序写入 [n] 编号资料
                                   │
                                   ▼
                          llm/chat（流式 / 非流式）
                                   │
                                   ▼
                          answer/citations：解析 [n] → 校验 → 重编号 → 映射片段
                                   │
                                   ▼
                  AnswerResult { answer, references[], retrieved[], warnings[] }
```

### 6.4 多轮助理链路

```
提问
 ├─ 加载会话（.agent-sessions/<id>.json），追加用户消息
 ├─ 超 token 预算 → memory/compressor 把最老一批消息并入「滚动摘要」
 │                  最近 AGENT_RECENT_TURNS 条永远保留原文
 ├─ memory/memory-index 用问题召回历史记忆（排除仍在最近窗口内的内容）
 ├─ retrieve/local 同时检索知识库
 ├─ agent/agent-context 两类来源统一编号 [1..n]：先文档后记忆，只靠 kind 区分
 ├─ 有工具 → agent/tool-loop：模型 → 调工具 → 回填 → 再问（最多 3 轮）
 ├─ answer/citations 校验编号、重编号、映射（每条带 kind: document | memory）
 └─ 写回会话；本轮同时写入记忆库，等它被压缩出窗口后即可被检索
```

### 6.5 关键接口与扩展点

| 扩展点 | 位置 | 改动方式 |
| --- | --- | --- |
| 换检索后端 | `Retriever` 接口 | 实现 `retrieve(query, topK)` 即可，提示词、引用、界面全部复用 |
| 换向量库 | `VectorIndex.search()` | 上规模时只替换这一个方法（如 HNSW / 向量数据库） |
| 加自定义工具 | `defineTool({...})` + `HostToolRegistry` | 与 MCP 工具合并成同一份给模型的工具列表 |
| 加技能 | `skills/*.md` | 写 frontmatter + 正文，下次启动生效，`GET /api/skills` 可见 |
| 加 MCP 服务器 | `mcp.json` | 支持原生 `servers` 与 Claude Desktop 的 `mcpServers` 写法；密钥用 `${VAR}` 引用 |
| 换生成模型 | `RAG_CHAT_BASE_URL` / `RAG_CHAT_MODEL` / `RAG_CHAT_API_KEY` | 只影响生成，向量化仍留百炼 |

---

## 7. 关键设计决策

| 决策 | 理由 | 代价 / 风险 |
| --- | --- | --- |
| 先按「章节 + 页」分组再切块 | 引用里的「§ 3.2」与 PDF 页码才准确；块不会横跨两个章节或两页 | 分组逻辑依赖解析质量，解析器出错会传导到切块 |
| 保留 120 字重叠 | 答案常落在两块交界处，重叠让两侧都能召回同一句 | 索引略大，同一句可能被引用两次 |
| 向量 + BM25 双路，用 RRF 融合 | 向量擅长语义、漏精确术语（错误码、环境变量名）；BM25 补这一路 | 两路召回增加一次查询成本；RRF 只看名次，权重需按语料调 |
| 引用编号由程序生成并校验 | 让模型自己数编号会指向错误文档，且很难排查 | 需要维护「编号 → 片段」映射与重编号逻辑 |
| 向量库用暴力余弦 | 万级片段只需几毫秒；ANN 是过度设计且难调试 | 十万级以上需要换实现 |
| 失败要吵，不静默降级 | 维度不匹配、索引损坏、向量缺失都直接报错；重排坏 JSON 降级为原顺序并回 warning | 首次运行对配置错误更敏感，需要清晰的报错文案 |
| 记忆「摘要 + 窗口 + 检索」三条腿 | 只留窗口会丢信息，只做摘要会丢细节且无法定位 | 每条记忆一次 embedding；记忆库无容量上限，长期使用需 TTL |
| 工具参数不合法就不执行 | 把校验错误原样回传给模型，让它下一轮自己改 | 多一次模型往返（上限 3 轮） |
| 写操作必须用户确认 | 模型能真写文件、真发请求，需人工把关 | 交互多一步；单轮命令需 `--yes` |

---

## 8. 配置说明（要点）

完整变量见 `.env.example`；这里只列交接时最需要注意的项。

| 分组 | 变量 | 默认 | 注意 |
| --- | --- | --- | --- |
| 必填 | `DASHSCOPE_API_KEY` | 无 | 按地域绑定，需与 `BAILIAN_REGION` 一致 |
| 必填 | `DEEPSEEK_API_KEY` | 无 | 生成与联网搜索；`RAG_CHAT_API_KEY` 留空时自动回退到它 |
| 云端检索 | `BAILIAN_WORKSPACE_ID` / `BAILIAN_INDEX_ID` / `BAILIAN_REGION` | 空 | 走 `bailian` 后端时必填 |
| 向量 | `RAG_EMBED_MODEL` / `RAG_EMBED_DIM` | `text-embedding-v4` / `1024` | **建库后改必须 `npm run ingest -- --force`** |
| 切块 | `RAG_CHUNK_CHARS` / `RAG_CHUNK_OVERLAP` / `RAG_CHUNK_MIN_CHARS` | 700 / 120 / 120 | 改完同样触发重建 |
| 检索 | `RAG_RETRIEVAL_MODE` / `RAG_TOP_K` / `RAG_CANDIDATES` / `RAG_RERANK` | `hybrid` / 3 / 30 / false | 重排会多一次模型调用 |
| 后端 | `RAG_RETRIEVER` | 代码 `local`，模板 `bailian` | 两者默认值不同，交接时务必确认 |
| 记忆 | `AGENT_MEMORY_SCOPE` / `AGENT_RECENT_TURNS` / `AGENT_MEMORY_BUDGET` | `session` / 6 / 2400 | `global` 跨会话共享，注意敏感内容 |
| MCP | `MCP_ENABLED` / `MCP_CONFIG` | `true` / `mcp.json` | 关掉不影响主流程 |
| 工具 | `AGENT_HOST_TOOLS` / `AGENT_CONFIRM_WRITES` | `true` / `true` | 关掉确认等于允许模型直接写盘 |
| 技能 | `AGENT_SKILLS` / `AGENT_SKILLS_DIR` / `AGENT_SKILL_ROUTER` | `true` / `skills` / `keyword` | `llm` 路由多一次调用 |
| 服务 | `PORT` | `7801` | 只监听 `127.0.0.1` |

---

## 9. 质量保障

### 9.1 测试

```powershell
npm test          # 112 个用例，node --test
npm run typecheck # tsc --noEmit
```

覆盖重点（16 个测试文件）：

| 领域 | 覆盖点 |
| --- | --- |
| 解析 | Markdown 标题栈与代码围栏、TXT 行号、HTML 表格与噪声、PDF 分页与扫描件告警 |
| 切块 | 章节分组、滑窗重叠、短尾块合并、分页、块 ID 稳定性 |
| 入库 | 增量复用、删除同步、索引缺失提示、维度不匹配 |
| 检索 | BM25 排序与中文召回、RRF 融合与权重 |
| 引用 | 重编号、非法编号剔除、参考文献映射、分数标签 |
| 问答 | 拒答时不误报「缺少依据」、幻觉编号被剔除 |
| 服务端 | 真起服务测 SSE 完整推送（含提前 abort 的回归）、400 校验 |
| 记忆 | 会话存取、记忆持久化与过滤、压缩、上下文编号、多轮召回并引用的全链路 |
| MCP | 握手 / 发现 / 调用 / 读资源、超时、命名空间、坏服务器隔离、工具循环 |
| 工具 | 参数校验（类型 / 必填 / 枚举 / 范围 / 多余字段）、路径穿越拦截、写确认 |
| 技能 | frontmatter 解析、坏文件跳过、关键词与 LLM 路由、查询改写解析 |
| 界面 | jsdom 里真正执行 `public/app.js`：流式渲染、引用角标、引用卡片 |

两个值得注意的测试工程决策：

- **PDF 夹具在代码里现场构造**（含正确的 xref 偏移），不把二进制文件塞进仓库。
- **流式取消的 bug 用测试钉住**：`req.on('close')` 在请求体读完时就触发，会导致「200 + 空 body」；测试用一个响应 abort 信号的假检索器复现，换回错误写法会在 70ms 内失败。

### 9.2 离线可测

`RAG_PROVIDER=mock` 提供确定性的哈希向量与模板回答，不访问网络。自动化测试全部走 mock + `inprocess` 传输，因此在无网络、无 Key、受限沙箱下都能跑通。

### 9.3 失败模式的显式处理

| 失败 | 行为 |
| --- | --- |
| 索引缺失 | 启动即报「索引不存在：.rag-index，请先执行 npm run ingest」 |
| 索引与模型维度不一致 | 启动即报错，并提示 `npm run ingest -- --force` |
| 索引三文件对不上 | 报「索引损坏，请重新入库」 |
| 向量化漏条 | 中止入库，不写零向量 |
| 重排返回坏 JSON | 降级为原顺序，原因作为 warning 返回 |
| MCP 单服务器连不上 | 只记录状态，不影响其它服务器与主流程 |
| 摘要生成失败 | 保留原文继续，原因作为 warning |

---

## 10. 评测

两个命令回答两个不同的问题：

| 命令 | 回答什么 | 什么时候跑 |
| --- | --- | --- |
| `npm run compare` | 自建链路 vs 云端知识库，**哪个更好** | 决定选哪个后端、评估「少维护一套索引」值不值 |
| `npm run eval` | 改完东西**有没有退化** | 动过切块 / 检索 / 提示词之后 |

### 10.1 对比：`npm run compare`

每道题先问本地、再问云端，两边各自记录：top-1 文档、引用条数、召回段数、耗时、完整回答、告警；终端逐题打印两行对比，最后汇总三项指标，完整结果写进 `data/eval/report.json`（含逐题完整回答，用于人工比对）。

```powershell
npm run ingest      # 本地那一路必须有索引，否则启动即报「索引不存在」
npm run compare
```

> 本地那一路提问时要把问题向量化，所以这条路**会真实调用百炼 embedding**（按 token 计费）。

### 10.2 回归：`npm run eval`

读 `data/eval/questions.json`，逐题判断「期望关键词是否出现在召回结果里」，最后给三项：召回命中率、有引用比例、平均耗时。改完检索或切块跑一遍，就能看出是变好还是变差。

```powershell
npm run eval                          # 本地索引
npm run eval -- --retriever bailian   # 云端知识库
```

> `RAG_PROVIDER=mock` 时「有引用比例」必然 100%（模板回答固定带引用），这个指标只在接真实模型后才有意义；召回命中率在 mock 下仍有一定参考价值。

### 10.3 三个汇总指标怎么读

**1）平均耗时：判断「换云端值不值这个延迟」**

```
平均耗时：    本地 2.10s / 云端 1.80s
```

它包含检索 + 生成整条链路。两边生成用的是同一个模型（当前都是 `deepseek-chat`），所以差值基本反映检索侧差异：本地是 embedding + 向量点积 + BM25（纯 CPU，毫秒级），云端是一次跨网 HTTP。

用法：云端明显更慢（比如 2.5s vs 1.5s），说明换来的是「少维护一套索引」，代价是每次问答多 1 秒；如果反而更快，通常是本地索引或重排拖慢了。

**2）平均引用条数：看「上下文给得够不够」**

```
平均引用条数：本地 3.0 / 云端 2.0
```

这是模型最终实际引用的片段数（不是召回的段数），反映两边喂给模型的材料密度：本地切 700 字/块、召 3 段；云端返回的 chunk 粒度由百炼控制，可能更碎或更长。

配合看「引用条数 / 召回段数」：云端召回 5 段只引 1 条，说明命中率低或排序差。

**3）top-1 命中同一篇文档：判断「两边认不认可同一份资料」**

```
top-1 命中同一篇文档：7/9（按文件名比对，忽略标题差异）
```

9 = 评测集里的题目总数，7 = 其中「两个后端排第一的文档是同一篇」的题目个数。它只衡量一致性，不判断谁答得对。

> 上面三段用的是示例输出，只说明格式与读法；本仓库最近一次实测的数字见 10.4。

### 10.4 实测结果（17 篇课程笔记 / 87 段 / 9 个问题）

| 指标 | 本地自建 | 百炼云端知识库 |
| --- | --- | --- |
| 召回命中 | 9 / 9 | 9 / 9 |
| 有引用比例 | 9 / 9 | 9 / 9 |
| 平均耗时 | 5.2 秒 | 6.4 秒 |
| 平均引用条数 | 3.1 | 1.7 |
| top-1 命中同一篇 | — | 8 / 9 |

入库成本：87 段、9 次请求、约 6.8k tokens、约 2 秒；第二次 `--force` 重建时向量全部复用，0 token。

### 10.5 双后端对照的观察（样本小，不作结论）

- **召回接近**：9 题里 8 题 top-1 命中同一篇，本地链路没有明显漏召回。
- **定位精度本地更细**：本地能到「§ 小节 · 第 42–48 行」，云端只能表达「从 X 小节到 Y 小节」。
- **引用条数本地更多**：本地 3.1 条 vs 云端 1.7 条（云端固定返回 5 段）。
- **本地更快**：省掉一次云端往返，平均快 1 秒左右。
- 云端另有 rerank、多租户、免运维，本表只覆盖「召回 + 引用」这一层。

### 10.6 回答质量的抽样表现

- 问「AURORA_DB_URL 的默认值是什么？」→ 回答「没有默认值」并引用原句，没有编造 5432。
- 问「Aurora 的创始人是谁？」→ 回答「根据现有资料无法回答」，不编造。
- 问「KV Cache 为什么不缓存 Q？」→ 按文档作答，引用到具体小节。

---

## 11. 已知限制与风险

| 限制 | 影响 | 缓解 / 后续 |
| --- | --- | --- |
| 无 OCR | 扫描版 PDF 抽不出文字 | `parse/pdf.ts` 加一条分支，接百炼文档智能 |
| Word 无页码 | `.docx` 引用只能定位到「§ 章节」 | 可接受；或解析时注入页码元数据 |
| 追问不做 query 改写 | 「它的默认值呢」这类省略主语的追问检索不稳 | 加一步 query rewriting：先补全实体再检索 |
| 无 ANN 索引 | 十万级片段以上变慢 | 替换 `VectorIndex.search()`（HNSW / 向量数据库） |
| 无权限过滤 | 所有入库文档对所有人可见 | 生产环境在检索后按 metadata 过滤 |
| 单进程、索引全量入内存 | 不能水平扩展 | 共享索引服务或改用向量数据库 |
| 记忆无容量上限 | 长期使用向量库无限增长 | 加 TTL / 重要性衰减；`npm run memory -- --prune-orphans` 清理孤儿 |
| MCP 服务器可执行本机命令 | 恶意配置等于任意命令执行 | `mcp.json` 只放可信来源；密钥走环境变量 |
| `stdio` 传输依赖子进程管道 | 受限沙箱会拒绝 `spawn` | 测试与受限环境用 `inprocess`；普通终端不受影响 |
| 思考模式增加成本 | 思考 token 计入输出计费、答案变慢 | 不需要时 `RAG_THINKING=false` |

---

## 12. 交接要点

### 12.1 必须知道的三件事

1. **`.env` 与 `mcp.json` 的边界**：`.env` 存真 Key 且不入库；`mcp.json` 被 git 跟踪，只能写 `${VAR}` 引用，不能写明文。
2. **索引与向量模型强绑定**：改 `RAG_EMBED_MODEL` / `RAG_EMBED_DIM` 必须 `npm run ingest -- --force`；记忆库里的旧向量同样作废（清空 `.agent-sessions/_memory`）。
3. **会话与记忆是两套存储**：删会话时现在会同步删它的记忆条目；历史遗留孤儿用 `npm run memory -- --prune-orphans` 清理，否则会永远检索不到却一直占向量。

### 12.2 容易踩的运行时坑

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 命令答完不退出 | stdio MCP 背后有活着的子进程，事件循环有句柄 | `cli.ts` 已在结束时统一 `close()`；新增命令别忘了 |
| 启动日志显示已连接，但调工具报「没有名为 X 的服务器」 | `main()` 提前返回，`finally` 把 MCP 连接关了 | `serve` 必须挂起到收到退出信号 |
| 流式回答偶发「200 + 空 body」 | 用 `req.on('close')` 判断客户端断开 | 改监听 `res.close` 并检查 `res.writableEnded`（`tests/server.test.ts` 已钉住） |
| 端口被占用 | 7801 被其它进程占着 | `npm run serve -- --port 7802`，或 `netstat -ano \| findstr :7801` |
| 换模型后检索结果变差 | 索引与当前模型维度不匹配 | 启动时会直接报错；按提示 `--force` 重建 |

### 12.3 日常命令

| 目的 | 命令 |
| --- | --- |
| 建 / 重建索引 | `npm run ingest` / `npm run ingest -- --force` |
| 单次提问（可切后端） | `npm run ask -- "问题" --retriever local\|bailian` |
| 多轮对话 | `npm run chat`（`/new` `/memory` `/exit`） |
| 列出会话 / 记忆规模 | `npm run sessions` / `npm run memory` |
| 启动网页 | `npm run serve -- --retriever local\|bailian` |
| 跑评测 / 双后端对比 | `npm run eval` / `npm run compare` |
| MCP 验活 | `npm run mcp`，或 `npm run mcp -- --call <工具> --args '{...}'` |
| 索引统计 | `npm run stats` |

---

## 13. 后续演进建议

按投入产出排序：

1. **Query 改写**：多轮里把「它」还原成实体再检索，直接改善追问体验。
2. **重排常开 + 分数阈值**：低于阈值直接答「资料不足」，进一步压低幻觉。
3. **块级评估**：标注「哪个块应该被召回」，让切块参数调优有量化依据。
4. **原文高亮**：引用片段在原文里高亮，做成可点击的原文预览。
5. **HyDE**：先让模型写假设答案再检索，适合问题与文档表述差异大的场景。
6. **规模化**：ANN 索引 + 索引服务化，解除单进程与内存限制。
7. **权限与多租户**：入库时写 metadata，检索后按用户过滤。

---

## 附录 A：术语

| 术语 | 含义 |
| --- | --- |
| RAG | 检索增强生成：先检索资料再让模型基于资料作答 |
| Chunk | 切块后的最小检索单元，带文本、哈希与定位信息 |
| locator | 片段定位信息，如「§ 3 部署 · 第 42–48 行」 |
| BM25 | 关键词检索算法，按词频与逆文档频率打分 |
| RRF | 倒数排名融合，只用名次融合多路召回，规避分数量纲差异 |
| 滚动摘要 | 历史超预算时把最老一批消息合并成的摘要 |
| MCP | Model Context Protocol，工具与数据源的标准化协议 |
| 技能包 | 一个 Markdown 文件，声明触发意图与检索策略，正文注入系统提示词 |
