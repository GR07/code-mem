# 码忆 CodeMem：RAG + 对话记忆的个人助理

一个既能查知识库、又能记住你说过什么的个人 agent。

名字取自「用代码与记忆，补全你的专业问答」——知识库是外部记忆，对话是内部记忆，两路都检索、都溯源。

- **文档解析**：Markdown / 纯文本 / HTML / PDF / Word，解析时保留页码、章节路径、行号
- **向量化入库**：百炼 `text-embedding-v4` 批量向量化，本地向量库，增量更新
- **检索召回**：向量 + BM25 双路召回，RRF 融合，可选 LLM 重排
- **答案溯源**：强制模型按 `[n]` 标注来源，服务端校验编号并映射回原文片段
- **对话记忆**：多轮会话持久化；历史超预算自动压缩成滚动摘要；被压缩的对话进向量库，提问时按需召回
- **MCP 外部工具**：接入 Model Context Protocol，启动时动态发现服务器提供的工具与数据源，交给模型按需调用
- **技能包**：按场景动态加载提示词与流程（检索技能含查询改写、混合检索、重排、意图路由）
- **个人助理界面**：网页多轮聊天，答案里的编号可点击——来源可能是知识库文档，也可能是你们之前的对话
- **思考过程可见**：开启思考模式后，模型的推理过程会实时显示在答案上方（可折叠）

> 没有 API Key 也能跑：`RAG_PROVIDER=mock` 会用确定性的哈希向量和模板回答跑通全流程，
> 便于演示与自动化测试；真实效果需要配置百炼 API Key。

> 偏「评审 / 交接」视角的文档见 [`docs/项目说明.md`](docs/项目说明.md)（同名 `.docx` 可直接提交或打印）。

---

## 1. 对应要求

| 要求 | 实现位置 | 关键点 |
| --- | --- | --- |
| 文档解析 | `src/parse/` | 每种格式各自产出"文本块 + 定位信息"，Word 复用 HTML 解析器 |
| 向量化入库 | `src/llm/embedder.ts`、`src/ingest/indexer.ts`、`src/store/vector-index.ts` | 分批（≤10 条）、按 `index` 归位、增量复用 |
| 检索召回 | `src/retrieve/` | 向量 + BM25 + RRF，可选重排 |
| 答案溯源引用 | `src/answer/` | 自建编号 → 提示词约束 → 解析校验 → 重编号 → 映射原文 |
| 对话记忆压缩检索 | `src/memory/`、`src/agent/` | 超预算压缩成滚动摘要，压缩内容进向量库，按问题语义召回 |
| MCP 外部工具 | `src/mcp/`、`mcp-servers/` | 动态发现工具与数据源，工具循环调用，结果回填给模型 |
| 自定义工具与参数校验 | `src/tools/` | `defineTool` 声明工具，调用前按 JSON Schema 校验，写操作需用户确认 |
| 技能包 | `src/skills/`、`skills/` | 按意图路由技能，动态注入提示词并切换检索策略（改写 / 混合 / 重排 / 知识库开关） |
| 知识库专业问答 | `src/server/`、`public/` | 多轮会话 + SSE 流式回答 + 引用/记忆双面板 |

---

## 2. 运行说明

**环境要求**：Node.js ≥ 24（项目直接运行 `.ts`，靠 Node 原生类型擦除，没有编译步骤）。

```powershell
# 打开终端，拿到项目
git clone git@github.com:GR07/code-mem.git
cd code-mem                      # 项目已在本机，就直接 cd 到 package.json 所在目录

# 安装依赖
npm install

# 复制当前目录下的示例配置文件 .env.example 一份并命名为 .env
Copy-Item .env.example .env      # 然后填 Key，见下表

# 如果连接本地需要建本地索引（RAG_RETRIEVER=local 必做）
npm run ingest

# 验证 MCP：列出配置里的服务器与工具（不是常驻进程，serve 启动时会自动连接）
npm run mcp

# 二选一：连接本地 / 云端
npm run serve -- --retriever local      # 本地索引 → http://127.0.0.1:7801
npm run serve -- --retriever bailian    # 云端百炼知识库 → 同一个端口
```

`.env` 里要填的值：

| 变量 | 作用 | 必填时机 |
| --- | --- | --- |
| `DASHSCOPE_API_KEY` | 向量化：`ingest` 建库，以及每次提问的查询向量 | 总是（离线跑通用 `RAG_PROVIDER=mock` 可免） |
| `DEEPSEEK_API_KEY` | 生成模型 + `deepseek-scout` 联网搜索 | 总是 |
| `BAILIAN_WORKSPACE_ID` | 百炼业务空间 ID（`llm-xxxx`） | 走云端检索时 |
| `BAILIAN_INDEX_ID` | 百炼知识库 ID（IndexId / pipeline_id，不是应用 ID） | 走云端检索时 |

> 模板默认组合：**百炼负责向量化与云端知识库检索，DeepSeek 负责生成与联网搜索**。
> 注意 `.env.example` 里 `RAG_RETRIEVER=bailian`，所以**不带 `--retriever` 时默认走云端**，用不到 `.rag-index`；
> 想默认走本地，把那一行改成 `local`，再执行一次 `npm run ingest`。

### 跑指标对比

```powershell
npm run ingest
npm run compare
```

它回答的是「两个后端差多少」，而不是「谁答得对」：同一批问题分别走本地索引与云端知识库，并排打印耗时、引用条数、top-1 是否命中同一篇文档，完整回答与指标说明写进 `data/eval/report.json`（该文件不入库）。

前提与代价：

- **必须有 `.rag-index`**（否则启动即报「索引不存在：.rag-index，请先执行 npm run ingest」）——先跑一次 `npm run ingest`。
- 本地那一路在提问时要把问题**真实向量化**，所以**会真实调用百炼 embedding**（按 token 计费），必须配 `DASHSCOPE_API_KEY`；云端那一路还要 `BAILIAN_WORKSPACE_ID` / `BAILIAN_INDEX_ID` 配好。
- 样本小且为单次运行，耗时受网络抖动影响，只能当参考，不是基准测试。

### 先离线跑通（不需要 Key）

```powershell
$env:RAG_PROVIDER='mock'
npm run ingest      # 解析 data/docs 下的文档并建索引
npm run ask -- "部署 Aurora 需要配置哪些环境变量？"
npm run serve       # 打开 http://127.0.0.1:7801
```

### 换成真实模型

```powershell
# .env 里填好 DASHSCOPE_API_KEY，然后：
npm run ingest -- --force      # 换个向量模型后必须重建索引
npm run serve
```

### 多轮对话（带记忆）

```powershell
npm run chat                          # 交互模式：/new 新建会话、/memory 看记忆、/exit 退出
npm run chat -- "第一句话"             # 单轮，打印 sessionId
npm run chat -- "接着聊" --session s-xxxx   # 继续某个会话
npm run sessions                      # 列出会话与记忆规模
npm run memory                        # 记忆库统计（条目 / 会话 / 孤儿）
npm run memory -- --prune-orphans     # 清理已删除会话留下的孤儿条目
npm run memory -- --clear             # 清空整个记忆库
```

网页版同一套能力：左侧是对话，右上角切换/新建/删除会话，右侧两个标签页分别是「引用来源」和「对话记忆」。

### 换成你自己的文档

把 PDF / Word / Markdown / TXT / HTML 放进 `data/docs/`（或设置 `RAG_DOCS_DIR`），
再执行一次 `npm run ingest`。**只有内容变化的文档会被重新向量化**，其余复用旧向量。

---

## 3. 整体架构

```
data/docs/*.{md,txt,html,pdf,docx}
        │  parse/            解析：文本块 + 页码 / 章节路径 / 行号
        ▼
   ParsedBlock[]
        │  ingest/chunker    切块：按章节+页分组 → 句子级滑窗 + 重叠
        ▼
      Chunk[]              文本、embedText、内容哈希、locator
        │  llm/embedder     向量化：text-embedding-v4，1024 维，10 条/批
        ▼
 .rag-index/               向量库：manifest.json + chunks.jsonl + vectors.f32
        │
   提问 ──┼─→ 向量召回 top30 ─┐
        │                    ├─ RRF 融合 → (可选 LLM 重排) → top K
        └─→ BM25 召回 top30 ─┘
                             │
                             ▼
                     answer/prompt    编号后的参考资料 + 严格提示词
                             │
                             ▼
                     llm/chat         qwen-plus（流式 / 非流式）
                             │
                             ▼
                    answer/citations  解析 [n] → 校验 → 重编号 → 映射片段
                             │
                             ▼
                  AnswerResult { answer, references[], retrieved[], warnings[] }
                             │
              ┌──────────────┴──────────────┐
              ▼                             ▼
        POST /api/ask              POST /api/ask/stream（SSE）
              └──────────→ 网页：答案 + 可点击引用 + 引用卡片
```

### 3.1 多轮模式（个人助理）

单轮问答只查知识库；多轮模式在此之上加了一条"记忆"路径：

```
用户提问
   │
   ├─ 加载会话（.agent-sessions/<id>.json）
   │
   ├─ 追加用户消息，检查历史 token 预算
   │     └─ 超预算 → memory/compressor 把最老的一批消息交给模型合并进「滚动摘要」
   │                最近 N 条永远保留原文，不进摘要
   │
   ├─ memory/memory-index   用问题去召回历史记忆（排除还在最近窗口里的内容）
   │     └─ 命中的旧对话 → 作为「历史对话 · [n]」参与引用
   │
   ├─ retrieve/local        同时检索知识库
   │     └─ 命中的片段 → 作为「知识库 · [n]」参与引用
   │
   ├─ agent/agent-context   两类来源统一编号 [1..n]：先文档后记忆
   │                        摘要 + 编号资料放进 system，最近对话作为真实消息轮次
   │
   ├─ llm/chat              无工具时流式生成
   │     └─ 有 MCP 工具时：agent/tool-loop 跑 模型 → 调工具 → 回填 → 再问（最多 3 轮）
   │
   ├─ answer/citations      校验编号 → 重编号 → 映射（每条带 kind: document | memory）
   │
   └─ 写回会话，并把这一轮存进记忆库（下次被压缩出窗口后就能被检索到）
```

---

## 4. 关键设计取舍

这些是答辩时最容易被问到的地方。

### 4.1 为什么先分组成"章节 + 页"，再切块

按字符硬切会把一句话、一个表格、一段代码拦腰截断。先按 `headingPath + page` 分组后：

- 一个块不会横跨两个章节，引用里的「§3.2 环境变量」才是准确的；
- PDF 的块不会横跨两页，页码不会错；
- 组内仍按句子滑窗，块尽量以完整句子开头结尾。

### 4.2 为什么保留重叠（overlap）

答案常常落在两个块的交界处。重叠让交界两侧的块都能召回同一句话。
代价是索引略大、同一句话可能被引用两次，所以重叠取块长的 15%~20%，不宜更大。

### 4.3 为什么要 BM25，明明有向量

向量擅长"意思相近"，但会漏掉精确术语：错误码 `E1024`、环境变量 `AURORA_DB_URL`、
函数名、型号。专业问答恰恰高频出现这类词，所以补一路关键词召回。

两者分数体系完全不同（余弦 0~1，BM25 无上界），**不能直接加权相加**。
RRF（倒数排名融合）只用名次，天然规避了这个问题：

```
score = Σ weight / (k + rank)     k=60
```

### 4.4 为什么引用编号必须由我们自己生成

如果让模型"自己数第几段"，它数错时引用会指向错误文档，而且读起来非常合理——
这是 RAG 最难排查的一类问题。所以：

1. 提示词里由程序写入 `[1] 文档：… ｜ 位置：…`；
2. 要求模型只能用这些编号；
3. 收到答案后**校验**：编号超出范围就剔除并记 warning；
4. 按首次出现顺序**重编号**成 1..n，前端拿到的编号永远连续有序；
5. 编号映射回片段，得到文档名、位置、原文、分数。

### 4.5 增量入库的三层复用

| 层级 | 判断依据 | 效果 |
| --- | --- | --- |
| 文档级 | 文件内容 sha1 未变 | 整篇跳过解析与切块 |
| 片段级 | 片段文本哈希已存在 | 复用旧向量（改标题、挪位置都不重算） |
| 请求级 | 待向量化文本先去重 | 两篇文档有相同段落只算一次 |

另外 `manifest.chunkerVersion` 记录了切块算法版本：改了切块代码但参数没变时，
也能识别出旧索引不可复用，自动重建。

### 4.6 为什么向量库是暴力检索

几千到几万片段时，暴力余弦只要几毫秒，ANN 索引（HNSW/FAISS）是过度设计，
还会引入一个不好调试的构件。三个纯文件（JSON 清单 + JSONL 元数据 + float32 矩阵）
可以被 git、被肉眼检查、被脚本迁移，对理解"向量库里到底存了什么"更直观。
真要上规模，只需要替换 `VectorIndex.search()`。

### 4.7 失败要吵，不要静默降级

- 向量维度与模型不匹配 → 启动时就报错（而不是检索结果悄悄变差）；
- 索引三个文件对不上 → 明确报"索引损坏，请重新入库"；
- 向量化漏了某条 → 中止入库，而不是写入一个零向量；
- 重排模型返回坏 JSON → 降级为原顺序，并把原因作为 warning 返回给用户看。

### 4.8 流式接口踩过的一个坑

`req.on('close')` 在**请求体读完**时就会触发，而不是客户端断开时。实测：请求体读完 3ms 后就触发，
而第一个事件要 300ms 后才写出去。用它判断"客户端走了"，会把还在等模型的响应自己掐断，
表现为 `200 + 空 body`，而且日志里什么都看不到——用 mock 模型测不出来，只有接真实模型才会暴露。

正确做法是监听 `res` 的 `close` 并检查 `res.writableEnded`：

```ts
res.on('close', () => {
  if (!res.writableEnded) abort.abort()
})
```

`tests/server.test.ts` 用一个"会响应 abort 信号"的假检索器把这个行为钉住了：
换回错误写法，测试会在 70ms 内失败。

### 4.9 对话记忆：为什么要"压缩 + 检索"两条腿

只保留最近 N 轮会丢信息，只做摘要会丢细节且无法定位，只做向量检索会缺少眼前的上下文。
所以是三条腿一起走：

| 机制 | 作用 | 代价 |
| --- | --- | --- |
| 滚动摘要 | 把最老的对话浓缩成一段话，压住 token 成本 | 细节丢失，只能"记得大意" |
| 最近窗口 | 最近 N 条保留原文，保证多轮连贯 | 占用预算，所以 N 不能大 |
| 向量检索 | 被压缩掉的对话进库，按问题语义取回细节 | 每条记忆一次 embedding |

几个刻意的决定：

- **压缩只在超预算时触发**，不是每轮都压；最近 `AGENT_RECENT_TURNS` 条永远不压缩，
  否则模型会"忘记刚才说过什么"。
- **记忆每轮都写入向量库**，但只有被压缩出最近窗口后才会被检索到——否则会和窗口里的原文重复注入，
  既浪费 token 又容易让模型复读。
- **两类来源共用一套编号**：知识库片段和历史对话都编号 `[n]`，只靠 `kind` 区分。
  这样引用解析/校验/重编号的代码完全复用，模型也只需要学一种引用格式。
- **记忆作用域可配**：`session`（默认，只在当前会话内检索）与 `global`（跨会话，适合长期个人助手）。
- **摘要失败不阻断回答**：压缩调用出错就保留原文继续，并把原因作为 warning 返回。
- **删除会话会一并删除它的记忆条目**：会话文件（消息 + 摘要）与记忆库是两套存储，
  只删前者会把记忆变成"永远检索不到的孤儿"（`session` 作用域下按 `sessionId` 过滤）。
  历史遗留的孤儿用 `npm run memory -- --prune-orphans` 清理。
- **记忆没有容量上限**：每条记忆占一个向量，长期使用需要 TTL 或重要性衰减；
  跨会话共享（`global`）时不区分敏感内容。

---

## 5. 目录结构

```
code-mem/
├── src/
│   ├── cli.ts               命令行：ingest / ask / chat / sessions / serve / stats / eval / compare
│   ├── config.ts            环境变量解析与校验（非法配置直接报错）
│   ├── runtime.ts           装配：配置 → 模型 → 索引 → 检索器 → 问答服务 → 助理
│   ├── types.ts             全流程共享的领域类型
│   ├── parse/               md / txt / html / pdf / docx
│   ├── ingest/
│   │   ├── chunker.ts       按章节+页分组，句子级滑窗
│   │   └── indexer.ts       增量入库流水线
│   ├── llm/
│   │   ├── client.ts        OpenAI 兼容客户端
│   │   ├── embedder.ts      向量化（含离线实现）
│   │   └── chat.ts          生成（含离线实现）
│   ├── store/vector-index.ts  本地向量库读写与检索
│   ├── retrieve/
│   │   ├── bm25.ts          BM25 + 中文分词
│   │   ├── fusion.ts        RRF 融合
│   │   ├── rerank.ts        LLM 重排（可选）
│   │   ├── local-retriever.ts  本地检索器
│   │   └── bailian-retriever.ts  百炼云端知识库（对照）
│   ├── answer/
│   │   ├── prompt.ts        单轮问答提示词
│   │   ├── citations.ts     引用解析、校验、重编号、映射
│   │   └── answerer.ts      单轮问答服务（流式 + 非流式）
│   ├── memory/
│   │   ├── types.ts         会话 / 消息 / 记忆条目的类型
│   │   ├── session-store.ts 会话持久化（一个会话一个 JSON）
│   │   ├── memory-index.ts  记忆向量库（复用 VectorIndex）
│   │   └── compressor.ts    超预算时把旧消息压成滚动摘要
│   ├── agent/
│   │   ├── agent-context.ts 摘要 + 记忆 + 资料统一编号组装上下文
│   │   ├── agent.ts         个人助理：压缩 → 召回 → 生成 → 引用 → 写回
│   │   └── tool-loop.ts     模型 → 工具 → 模型的调用循环（轮数/长度护栏）
│   ├── mcp/
│   │   ├── protocol.ts      MCP 协议类型与 JSON-RPC 消息
│   │   ├── transport.ts     stdio / inprocess 两种传输
│   │   ├── client.ts        握手、动态发现、工具与资源调用
│   │   └── registry.ts      多服务器聚合、命名空间、失败隔离
│   ├── tools/
│   │   ├── types.ts         defineTool：宿主工具的定义形状
│   │   ├── validate.ts      JSON Schema 参数校验（带可回报的错误信息）
│   │   ├── builtin.ts       内置工具：读文件 / 列笔记 / 写笔记
│   │   └── toolbox.ts       宿主工具与 MCP 工具合并、校验后分发
│   ├── skills/
│   │   ├── types.ts         技能定义（检索开关、工具白名单、正文）
│   │   ├── loader.ts        skills/*.md 的 frontmatter 解析与加载
│   │   ├── router.ts        意图路由（关键词 / LLM）
│   │   ├── rewrite.ts       查询重写与扩展
│   │   └── note.ts          笔记标题提取（含启发式兜底）
├── skills/                   技能包（retrieval-qa、web-search、ai-agent）
│   ├── server/app.ts        Express 路由 + SSE
│   └── util/                日志、文本、异步、文件、分词、JSON
├── mcp-servers/demo-tools.ts  内置演示 MCP 服务器（3 个工具 + 文档数据源）
├── mcp.json                 MCP 服务器配置（deepseek-scout 网页搜索 + 内置 demo）
├── public/                  网页（原生 JS，无构建）
├── data/docs/               知识库文档（当前 17 篇 NLP / Transformer 课程笔记）
├── data/examples/           Aurora 示例文档与它的评测集（演示用，不参与入库）
├── data/eval/questions.json 小评测集
├── tests/                   112 个测试
└── .env.example             配置模板
```

运行时还会生成两个目录（都在 `.gitignore` 里）：`.rag-index/` 知识库向量索引、`.agent-sessions/` 会话与记忆。

---

## 6. 配置说明

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DASHSCOPE_API_KEY` | 无（必填） | 百炼 API Key，按地域绑定 |
| `DASHSCOPE_BASE_URL` | 北京兼容模式地址 | 换成新域名（带业务空间 ID）也可以 |
| `RAG_EMBED_MODEL` | `text-embedding-v4` | 建库后不可随意更换 |
| `RAG_EMBED_DIM` | `1024` | 必须与模型支持的维度一致，改了要重建索引 |
| `RAG_EMBED_BATCH` | `10` | v3/v4 的硬上限就是 10 |
| `RAG_CHAT_MODEL` | `qwen-plus` | 可换 `qwen3.7-plus`；配合下面两行也可换成 DeepSeek 的 `deepseek-chat` |
| `RAG_CHAT_BASE_URL` | 同 `DASHSCOPE_BASE_URL` | 只给**生成**换端点（如 `https://api.deepseek.com`），向量化仍留百炼 |
| `RAG_CHAT_API_KEY` | 同 `DASHSCOPE_API_KEY` | 生成模型专用 Key；留空且端点含 `deepseek` 时回退到 `DEEPSEEK_API_KEY` |
| `RAG_THINKING` | `true` | 开启思考模式：请求带 `enable_thinking`（仅百炼支持，换成 DeepSeek 时不发送），展示 `reasoning_content`（增加输出 token） |
| `RAG_CHUNK_CHARS` / `RAG_CHUNK_OVERLAP` | `700` / `120` | 切块长度与重叠 |
| `RAG_RETRIEVAL_MODE` | `hybrid` | `dense` 只用向量；`hybrid` 向量 + BM25 |
| `RAG_TOP_K` / `RAG_CANDIDATES` | `3` / `30` | 最终段数 / 每路召回数；网页的「召回」下拉框启动时读这个值，可在页面临时改 |
| `RAG_RERANK` | `false` | 全局默认是否做 LLM 重排；技能可覆盖（技能声明优先于此值），网页不再提供开关 |
| `RAG_RETRIEVER` | `local` | 代码默认 `local`；`.env.example` 模板默认 `bailian`（走云端知识库，不需要建索引） |
| `AGENT_MEMORY_SCOPE` | `session` | `session` 只在本会话检索记忆；`global` 跨会话共享 |
| `AGENT_RECENT_TURNS` | `6` | 最近多少条消息保留原文（不压缩） |
| `AGENT_MEMORY_BUDGET` | `2400` | 历史部分（摘要 + 最近窗口）的 token 预算，超了触发压缩 |
| `AGENT_MEMORY_TOP_K` | `3` | 每轮按需召回多少条历史记忆 |
| `AGENT_MEMORY_MIN_SCORE` | `0.25` | 记忆召回的相似度下限（0 表示不过滤） |
| `AGENT_SESSION_DIR` | `.agent-sessions` | 会话与记忆存放目录 |
| `MCP_ENABLED` | `true` | 是否启用 MCP 外部工具 |
| `MCP_CONFIG` | `mcp.json` | MCP 服务器配置文件 |
| `AGENT_HOST_TOOLS` | `true` | 是否启用宿主内置工具（读写文件、存笔记） |
| `AGENT_CONFIRM_WRITES` | `true` | 写操作是否需要用户确认 |
| `AGENT_SKILLS` | `true` | 是否启用技能包 |
| `AGENT_SKILLS_DIR` | `skills` | 技能目录（`*.md`） |
| `AGENT_SKILL_ROUTER` | `keyword` | 技能路由：`keyword` 关键词匹配；`llm` 让模型判断（多一次调用） |
| `BAILIAN_WORKSPACE_ID` / `BAILIAN_INDEX_ID` | 空 | 百炼检索需要 |
| `RAG_PROVIDER` | `dashscope` | `mock` 为离线模式 |
| `PORT` | `7801` | 网页端口 |

---

## 7. 引用溯源的完整链路

一次问答在服务端的实际数据流（`src/answer/answerer.ts` → `citations.ts`）：

```
召回 3 段
  ① 安装手册.md ｜ § 3 部署 ｜ 相似度 82%
  ② 权限说明.md ｜ § 2 角色 ｜ 相似度 61%
  ③ 计费说明.md ｜ § 1 版本 ｜ 相似度 44%

提示词里编号：  [1] 文档：安装手册.md ｜ 位置：§ 3 部署 … 正文 …
              [2] 文档：权限说明.md ｜ 位置：§ 2 角色 … 正文 …
              [3] 文档：计费说明.md ｜ 位置：§ 1 版本 … 正文 …

模型回答：     部署前需要准备数据库与 Redis[1]，账号由平台管理员创建[2]。

服务端处理：    校验编号 1、2、3 都在范围内 → 按出现顺序重编号 → 映射回片段
```

返回结构：

```json
{
  "answer": "部署前需要准备数据库与 Redis[1]，账号由平台管理员创建[2]。",
  "references": [
    { "index": 1, "docTitle": "安装手册.md", "locatorLabel": "§ 3 部署", "scoreLabel": "相似度 82%", "snippet": "…" },
    { "index": 2, "docTitle": "权限说明.md", "locatorLabel": "§ 2 角色", "scoreLabel": "相似度 61%", "snippet": "…" }
  ],
  "retrieved": [ { "docTitle": "安装手册.md", "cited": true }, { "docTitle": "计费说明.md", "cited": false } ],
  "warnings": []
}
```

可能出现的 warning：

- `答案引用了不存在的编号 [7]，已移除`（模型幻觉）
- `答案没有标注任何引用来源，结论可能缺少依据`
- `参考资料超出长度预算，已丢弃 N 段`
- `重排返回的 JSON 无法解析，已按原顺序返回`

---

## 8. 接入你已建好的百炼知识库（对照）

百炼控制台建的知识库有三条程序化检索路径：

| 路径 | 鉴权 | 适合 |
| --- | --- | --- |
| OpenAPI `bailian.Retrieve` | AccessKey 签名 | 已有 AK，参数最全 |
| **RAG API `/api/v1/indices/rag/index/retrieve`** | **API Key** | **本项目采用**，只要 Key |
| 知识检索服务 `/api/v1/indices/knowledge/search` | API Key | 需要先在控制台发布检索服务 |

配置方式：

```dotenv
RAG_RETRIEVER=bailian
BAILIAN_WORKSPACE_ID=llm-xxxxxxxx
BAILIAN_INDEX_ID=你的知识库ID
BAILIAN_REGION=cn-beijing
# 可选：透传该接口的其它字段（官方未完整公开 TopK/重排参数）
# BAILIAN_EXTRA_BODY={"dense_similarity_top_k":20}
```

> ⚠️ 该接口的返回结构官方文档没有完整公开，不同空间可能返回
> `data.nodes` / `nodes` / `Data.Nodes`，`Metadata` 可能是对象也可能是 JSON 字符串。
> `src/retrieve/bailian-retriever.ts` 做了宽松解析：先按已知路径找，再广度优先
> 找形似片段的数组；找不到时会把响应的顶层字段打进日志，方便按实际返回微调。

两条后端共用同一个 `Retriever` 接口，所以"本地自建"和"云端托管"可以用同一套
提示词、引用逻辑与界面，直接对比召回效果。

### 实测状态

- **端点可达性已验证**：用无效 Key 请求
  `https://{WorkspaceId}.{region}.maas.aliyuncs.com/api/v1/indices/rag/index/retrieve`
  返回 `401 InvalidApiKey`，说明地址拼接与请求格式正确，只差一个有效 Key。
- **真实返回结构（已实测）**：

  ```json
  {
    "code": "Success",
    "data": {
      "total": 19,
      "nodes": [
        {
          "score": 0.252,
          "text": "……切片正文……",
          "metadata": {
            "doc_name": "3.多头注意力机制",
            "title": "核心思想",
            "hier_title": "",
            "page_number": [0],
            "doc_url": "https://….md?Expires=…",
            "nid": "3d61-0|3d61-2|…"
          }
        }
      ]
    }
  }
  ```

  要点：字段是小写 `text` / `metadata`（不是 `Text` / `Metadata`）；`metadata` 是对象；
  `page_number` 是**0 基数组**（首块为 `[0]`）；`doc_url` 是带签名的原始文件地址。
- **页码只在分页文档上展示**：Markdown/TXT 的 `page_number` 恒为 `[0]`，
  按 `doc_url` 扩展名判断，非 PDF 时不显示页码，避免出现"Markdown 第 1 页"这种误差。
- **错误按状态码分类**：401 提示 Key 无效或地域不匹配、403 提示空间权限、
  404 提示知识库 ID 不对、429 提示限流，而不是只丢一个状态码让人猜。
- **返回结构解析有离线测试**：`tests/bailian.test.ts` 覆盖了 `data.nodes`、
  JSON 字符串形式的 Metadata、深层嵌套、空片段、Markdown 不标页码等形态。
- **`total=0` 表示知识库没有可检索内容**：接口会正常返回
  `{"code":"Success","data":{"total":0,"nodes":[]}}`，这不是报错。到控制台确认
  「文档列表」里有文档、「索引状态」是已完成——新建的知识库要先上传文档并等索引构建完成。

### 对比两个后端

```powershell
npm run compare                          # 同一批问题并排跑两个后端（见第 9 节）
npm run ask -- "标准版和专业版有什么区别？" --retriever local
npm run ask -- "标准版和专业版有什么区别？" --retriever bailian
npm run eval -- --retriever bailian      # 用同一套评测集跑云端后端
```

`--retriever` 只影响本次命令，不改 `.env`，所以两条链路可以反复来回切。

---

## 9. 评测与对照

### 跑评测

```powershell
npm run eval                          # 本地索引
npm run eval -- --retriever bailian   # 百炼云端知识库
```

读 `data/eval/questions.json`，逐题输出：召回是否命中期望关键词、召回段数、引用条数、耗时，
最后汇总命中率。

> `RAG_PROVIDER=mock` 时"有引用比例"必然 100%（模板回答固定带引用），
> 这个指标只在接真实模型后才有意义；召回命中率在 mock 下也有一定参考价值。

### 实测结果（当前语料：17 篇 NLP / Transformer 课程笔记，87 段）

| 指标 | 本地自建 | 百炼云端知识库 |
| --- | --- | --- |
| 召回命中 | 9 / 9 | 9 / 9 |
| 有引用 | 9 / 9 | 9 / 9 |
| 平均耗时 | 5.2 秒 | 6.4 秒 |
| 平均引用条数 | 3.1 | 1.7 |
| top-1 命中同一篇 | — | 8 / 9 |

入库成本：87 段、9 次请求、约 6.8k tokens、2 秒。第二次 `--force` 重建时向量全部复用，0 token。

### `npm run compare`：同一批问题并排看

```powershell
npm run compare
```

它同时起两个后端，对同一批问题各问一遍，打印 top-1 来源、引用条数、耗时，
并把完整回答写到 `data/eval/report.json`。报告里带着自解释的元数据：

- `summary`：终端打印的三项汇总（平均耗时 / 平均引用条数 / top-1 一致数）；
- `legend`：每个字段的含义 + 三条统计口径提醒（样本小、两侧无引用算一致、文档命名不一致算不同）；
- `rows`：逐题的 `local` / `cloud` 两侧完整回答，用于人工比对。

实测片段：

| 问题 | 本地 top-1 | 云端 top-1 |
| --- | --- | --- |
| KV Cache 为什么只缓存 K 和 V | `8.KVCache` · § Q 去哪了？ · 第 42–48 行 | `8.KVCache` · § 那如果再预测下一个字呢 … KV Cache 缓存多久？ |
| Prompt Cache 和 KV Cache 的区别 | `9.PromptCache` · § 和 KV Cache 的区别 › 加速的环节 · 第 40–44 行 | `9.PromptCache` · § 为什么笃定前面的提示词每次计算出来的都一样？ … |
| N-gram 的局限 | `N-gram（自然语言处理技术的演进过程）` · 第 4–8 行 | `1.N-gram` · § 核心思想 … 问题 |

观察（样本很小，不足以断言谁更好）：

- **召回层面两者接近**：9 个问题里 8 个 top-1 命中同一篇文档，说明本地链路没有明显漏召回。
- **定位精度本地更细**：本地能落到「§ Q 去哪了？ · 第 42–48 行」这种行列级；
  云端把整篇切成了少数大块（`title` 字段用 `|` 把十几个小标题连在一起），
  所以位置只能表达成"从 X 小节到 Y 小节"。
- **引用条数本地更多**：本地 top-6 里被引用的平均 3.1 条，云端 1.7 条（云端固定返回 5 段）。
- **本地更快**：省掉了云端一次往返，平均快 1 秒出头。
- 云端还有 rerank、多租户、免运维等能力，本表的对比只覆盖"召回 + 引用"这一层。

### 单次回答的表现

- 「AURORA_DB_URL 的默认值是什么？」→ 回答"没有默认值"并引用原句，没有顺着"数据库连接串"编造 5432。
- 「Aurora 的创始人是谁？」→ 回答"根据现有资料无法回答"，不编造。
- 「KV Cache 为什么不缓存 Q？」→ 按文档回答"Q 只用一次，不会再生成新的 O"，引用到具体小节。

---
## 10. 已知限制

- **扫描版 PDF 抽不出文字**：没有接 OCR。需要时可在 `parse/pdf.ts` 加一条分支，
  调百炼文档智能（Document Mind）。
- **Word 没有页码**：`.docx` 只有章节结构，引用定位到"§ 章节"而不是页码。
- **追问没有 query 改写**：像「它的默认值呢」这种省略主语的追问，靠最近窗口和记忆让模型自己理解，
  检索时不会把「它」还原成实体。要更稳需要加一步 query rewriting（先用模型补全问题再检索）。
- **无 ANN 索引**：十万级以上片段需要换 HNSW 或向量数据库。
- **无权限过滤**：所有入库文档对所有人可见；生产环境应在检索后按 metadata 过滤。
- **单进程**：索引全量加载进内存，多实例部署需要共享索引或改用向量数据库。

## 11. 可以继续做的扩展

1. **Query 改写**：多轮对话里把"它"还原成实体，再检索。
2. **HyDE**：先让模型写一段假设答案，用它去检索。
3. **重排常开 + 阈值**：分数低于阈值时直接回答"资料不足"，减少幻觉。
4. **块级评估**：标注"哪个块应该被召回"，量化切块参数改动的影响。
5. **原文高亮**：把引用片段在原文里高亮，做成可点击的原文预览。

## 12. 测试

```powershell
npm test          # 112 个用例
npm run typecheck # tsc --noEmit
```

覆盖范围：

| 文件 | 覆盖点 |
| --- | --- |
| `config.test.ts` | 配置校验、非法值报错、dotenv 解析 |
| `parse.test.ts` | Markdown 标题栈 / 代码围栏、TXT 行号、HTML 表格与噪声、PDF 分页（含扫描件告警） |
| `chunker.test.ts` | 章节分组、滑窗重叠、短尾块合并、分页、块 ID 稳定性、换行保留 |
| `citations.test.ts` | 重编号、非法编号剔除、参考文献映射、分数标签 |
| `retrieval.test.ts` | BM25 排序与中文召回、RRF 融合与权重 |
| `vector-index.test.ts` | 读写往返、余弦排序、损坏检测、维度不匹配 |
| `answer.test.ts` | 拒答不误报"缺少依据"、不存在的编号被剔除 |
| `bailian.test.ts` | 云端检索适配器：401 提示、nodes 解析、Metadata 字符串、深层嵌套、空结果、请求体与地址 |
| `server.test.ts` | 真起服务：SSE 完整推送（能复现提前 abort 的 bug）、400 校验 |
| `memory.test.ts` | 会话存取、记忆索引持久化与过滤、压缩、上下文编号、多轮召回并引用的完整链路 |
| `mcp.test.ts` | MCP 握手/发现/调用/读资源、超时、命名空间、坏服务器隔离、工具循环 |
| `mcp-config.test.ts` | 兼容 `mcpServers` 写法、`${VAR}` 展开、缺变量报错、坏配置隔离 |
| `tools.test.ts` | 参数校验（类型/必填/枚举/范围/多余字段）、宿主工具执行、路径穿越拦截、写操作确认的允许与拒绝 |
| `skills.test.ts` | 技能解析与默认值、坏文件跳过、关键词路由、LLM 路由、查询改写解析 |
| `pipeline.test.ts` | 入库→问答→引用全链路、增量复用、删除同步、索引缺失提示 |
| `ui.test.ts` | 在 jsdom 里真正执行 `public/app.js`：流式渲染、引用角标、引用卡片 |

PDF 测试不依赖外部文件：`tests/helpers/pdf.ts` 现场构造一个合法的两页 PDF
（含正确的 xref 偏移），避免把二进制夹具塞进仓库。

---

## 13. MCP 外部工具（动态发现与扩展）

知识库和记忆之外，agent 还需要"动手"：查当前时间、做精确计算、读取外部系统。
[MCP（Model Context Protocol）](https://modelcontextprotocol.io) 把这些能力标准化：
工具由服务器声明，客户端在启动时动态发现，宿主代码不需要为每个工具写一遍适配。

### 接了什么

`mcp.json` 里声明服务器，启动时逐个连接：握手（`initialize`）→ 拉工具（`tools/list`）
→ 有资源能力就再拉数据源（`resources/list`）。单个服务器失败只记录状态，不影响其它服务器和主流程。

### 配置：兼容 Claude Desktop 写法，密钥走环境变量

`mcp.json` 同时支持本项目原生写法（`servers`，可声明 `transport` / `module`）和
Claude Desktop / Cursor 通用的 `mcpServers` 写法（有 `command` 即视为 stdio）：

```json
{
  "mcpServers": {
    "deepseek-scout": {
      "transport": "inprocess",
      "module": "mcp-servers/deepseek-scout-node.ts",
      "timeoutMs": 60000
    },
    "demo": { "transport": "inprocess", "module": "mcp-servers/demo-tools.ts" }
  }
}
```

带 `command` 的条目走 stdio（例如 `"command": "uvx", "args": ["deepseek-scout-mcp@latest"]`），
`transport: "inprocess"` 则在当前进程里直接加载模块。字符串里的 `${VAR}` 会从环境变量展开，缺变量时会明确报出缺哪一个。
密钥放 `.env`、配置里只写引用——`mcp.json` 是被 git 跟踪的，直接写明文会泄进仓库。

### 接入 DeepSeek Scout（真实搜索服务器）

`deepseek-scout` 封装了 DeepSeek 的搜索与抓取两个 REST 接口。官方实现是 Python 的 FastMCP 包
（`uvx deepseek-scout-mcp@latest`）；本项目用的是等价的 Node 版（`mcp-servers/deepseek-scout-node.ts`，
走 inprocess 传输，工具名、参数 schema 与返回结构都与官方版一致），因此**不需要安装 uv / Python**。
握手后动态发现两个工具：

| 工具 | 作用 | 参数 |
| --- | --- | --- |
| `deepseek_search` | 网页搜索，返回结构化结果（标题 / 链接 / 站点 / 日期 / 摘要 / 可信度） | `query`、`count`、`ori_question`、`need_content` |
| `deepseek_fetch` | 抓取指定网页并转成 Markdown 正文 | `url` |

实测：`deepseek_search("DeepSeek V4 模型发布", count=3)` 返回 4180 字符的结构化结果。
验证命令：

```powershell
npm run mcp                        # 列出服务器与工具
npm run mcp -- --call deepseek-scout__deepseek_search --args '{"query":"DeepSeek V4","count":3}'
npm run chat -- "帮我搜一下 DeepSeek V4 发布的消息，总结三条要点"
```

> 搜索结果来自工具而不是知识库，所以回答里不会带 `[n]` 编号——这是预期行为：
> 引用编号只用于知识库文档与历史记忆，工具结果由模型直接转述（通常会带上来源 URL）。

### 工具怎么进到模型

两种传输（`src/mcp/transport.ts`）：

| 传输 | 实现 | 适用 |
| --- | --- | --- |
| `inprocess` | 动态 `import` 模块，进程内直连 | 内置工具服务器、测试、受限环境 |
| `stdio` | 启动子进程，按行收发 JSON-RPC | 绝大多数现成 MCP 服务器 |

协议层（JSON-RPC 配对、超时、错误转换）在 `src/mcp/client.ts`，与传输层解耦，
所以换传输不用改客户端。

### 工具怎么进到模型

1. 注册表把 MCP 工具转成 OpenAI function calling 定义，名字加命名空间：`demo__calculator`
2. 请求带上 `tools`，模型返回 `tool_calls`
3. `src/agent/tool-loop.ts` 执行调用，把结果作为 `role: "tool"` 的消息回填，再问模型
4. 最多 3 轮；超了用 `tool_choice: "none"` 强制模型基于已有结果作答；单次工具结果截断 4000 字

数据源（resources）会被合成一个 `demo__read_resource(uri)` 工具，模型需要读整篇文档时自己调。

### 实测（真实模型）

演示服务器 `mcp-servers/demo-tools.ts` 提供 3 个工具 + 17 个数据源：

| 问法 | 行为 | 结果 |
| --- | --- | --- |
| 现在几点了？请用工具查 | 调用 `demo__now` | "现在是 2026 年 12 月 1 日 22 点 49 分 03 秒" |
| 用工具算 (123*45+678)/3 | 调用 `demo__calculator` | 2071（6ms） |
| 用工具读 4.位置编码.md 全文并总结 | 调用 `demo__read_document` | 结合整篇内容 + 知识库片段作答 |
| 刚才的搜索用了 MCP 吗？ | 无需调工具，直接答 | "是，用的是 MCP 服务器 `deepseek-scout` 的 `deepseek_search`" |

### 注意

- **工具调用也是流式的**：`tools` + `stream` + `enable_thinking` 三者同时用，实测可用
  （思考、工具调用、答案都是边生成边推送）。若换成不支持的模型，可把
  `runToolLoop` 的 `streaming` 开关关掉退回非流式。
- **MCP 服务器是可以执行本机命令的**，`mcp.json` 里只放你信任的服务器。
- **命令行退出前必须关闭 MCP 连接**：stdio 传输背后是活着的子进程，不关的话 Node 事件循环
  永远有句柄，表现为"答完了却不退出"。`cli.ts` 在命令结束（含出错）时统一关闭，`serve` 收到
  Ctrl+C 也会先关连接再退出。**反过来要注意**：`serve` 必须一直挂起到收到退出信号，
  否则 `main()` 一返回就会触发这个统一关闭，把还在提供服务的 MCP 连接关掉
  （症状是启动日志显示已连接、但调用工具时提示"没有名为 X 的 MCP 服务器"）。
- `stdio` 传输依赖子进程管道，受限沙箱会拒绝 `spawn`（本项目的自动化测试因此只用
  `inprocess`）；在普通终端里运行不受影响。

---

## 14. 思考过程（thinking 模式）

`RAG_THINKING=true`（默认）时，请求会带上百炼的扩展字段 `enable_thinking: true`，
模型把推理过程放在 `reasoning_content` 里返回，而不是混进正文。

实现要点：

- 非流式：读 `message.reasoning_content` → `ChatCompletion.reasoning`；
- 流式：读 `delta.reasoning_content` → `thinking` 事件逐段推给前端（实测一次问答推了 297 个 thinking 事件）；
- 工具循环是非流式的，思考过程在最后一次性给出；**带工具时也是流式的**——实测一次
  MCP 工具问答的事件序列是 `thinking ×154 → tool ×1 → delta ×20 → final`。
- 网页把它放在答案上方的折叠块里，**答案开始输出时自动收起**，点一下就能重新展开；
- 命令行 `npm run chat` 会在答案前打印 `💭 思考过程`。

实测（qwen-plus）：

| 问题 | 思考长度 | 表现 |
| --- | --- | --- |
| 为什么位置编码是必要的？ | 1365 字 | 能看到它逐条权衡资料 [1]–[6]，再组织回答 |
| 残差连接为什么能缓解梯度消失？ | 2320 字 | 流式推送，思考过程和答案分开显示 |

成本：思考 token 计入输出计费（`completion_tokens_details.reasoning_tokens`），
同一问题会比不开思考慢、也贵一些；不需要时把 `RAG_THINKING` 设为 `false`。
---

## 15. 工具系统（自定义 / 校验 / 执行 / 确认）

对应"自定义工具定义、参数校验与调用执行（查询、读写、调接口）"这四项：

| 能力 | 实现 |
| --- | --- |
| 自定义工具定义 | `defineTool({ name, description, parameters, handler })`，与 MCP 工具合并成**一份**给模型的工具列表 |
| 参数校验 | 执行前按 JSON Schema 校验（type / required / enum / 范围 / pattern / additionalProperties） |
| 调用执行 | 查询：`read_file`、`list_notes`、`deepseek_search`；读写：`write_note`；调接口：MCP 服务器 |
| 真实操作能力 | 真读磁盘、真写文件、真发网络请求、真跑 MCP 协议（stdio 或 inprocess） |

### 写一个工具

```ts
defineTool({
  name: 'read_file',
  description: '读取数据目录下的文本文件',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  handler: async ({ path }) => ({ ok: true, text: await readFile(String(path), 'utf8') }),
})
```

放进 `HostToolRegistry` 就生效。工具名不能包含 `__`——那个前缀保留给 MCP 服务器（`deepseek-scout__deepseek_search`）。

### 参数校验：不合法就不执行，让模型自己改

```
模型传参 → 校验 → 不通过 → 把错误原样作为工具结果回传：
「参数校验失败：参数 count 应为 integer，实际是 string。请按 schema 修正后重试。」
```
模型下一轮会自己改正（最多 3 轮）。这比直接抛"工具调用失败"对用户友好得多，也避免了带错参数去动磁盘。

### 写操作确认

`write: true` 的工具执行前先问用户：

```
thinking… → confirm(write_note, {title, content})
              ├─ 用户点「允许」 → tool ok=true  → 真正写入
              └─ 用户点「拒绝」 → tool ok=false「用户拒绝执行」→ 模型如实回答没写
```

- **网页**：`/api/chat/stream` 推 `confirm` 事件 → 前端弹确认框 → `POST /api/chat/confirm` 回传决定；
- **命令行**：交互模式直接问 `(y/N)`；单轮模式要加 `--yes`，否则按拒绝处理；
- **超时**：120 秒没人回应按拒绝处理，不会把流挂死。

### 实测

| 用例 | 事件 | 结果 |
| --- | --- | --- |
| 允许写入 | `confirm → tool ok=true` | `notes/验收笔记.md` 落盘（51 字），模型回答含路径与字数 |
| 拒绝写入 | `confirm → tool ok=false「用户拒绝执行」` | 磁盘无文件，模型回答"未保存，是否需要调整内容" |

### 安全边界

- 内置工具限制在 `data/` 目录内，`../` 路径穿越会被拒绝（有测试覆盖）；
- 写操作默认需要确认；`AGENT_CONFIRM_WRITES=false` 才会跳过，关之前想清楚；
- MCP 服务器能执行本机命令，`mcp.json` 只放可信来源。
---

## 16. 技能包（Skill）

"技能包按场景动态加载提示词与流程，沉淀可复用的领域能力"。

一个技能就是一个 Markdown 文件（`skills/*.md`）：frontmatter 声明"什么时候用、用什么检索策略、能调哪些工具"，正文就是注入系统提示词的流程与规范。命中技能才把正文塞进上下文，没命中就用默认技能——这就是"按场景动态加载"。

### 内置两个技能

| 技能 | 适用场景 | 检索策略 | 工具 |
| --- | --- | --- | --- |
| `retrieval-qa` 检索与查询 | 概念、原理、参数、默认值 | 查询改写 + 混合检索 + 重排 + 查知识库 | 不限 |
| `web-search` 联网搜索 | 最新消息、实时信息 | 不查知识库 | 只允许 `deepseek-scout` 的搜索与抓取 |
| `ai-agent` 概念补全 | AI Agent 概念（ReAct、工具调用、多智能体…） | 查知识库；**检索不到就详细回答并保存笔记** | 只允许 `write_note` |

### 图里四项能力落在哪

| 图中能力 | 实现 |
| --- | --- |
| 查询重写与扩展 | `rewriteQuery`：一次模型调用产出"自包含问句 + 2 条改写"，多路召回后用 RRF 融合（`mergeMultiQuery`） |
| 混合检索 | 向量 + BM25；技能可用 `hybrid: false` 关掉，只走向量 |
| 重排序 | 技能 `rerank: true` 时对召回结果再打分（LLM 重排） |
| 意图路由 | 关键词匹配（默认、零成本）或 LLM 路由（`AGENT_SKILL_ROUTER=llm`）；没命中走 `default: true` 的技能 |

### 写一个技能

```markdown
---
id: my-skill
name: 我的技能
description: 一句话说明它解决什么场景
intents: 关键词1, 关键词2
rewrite: true
hybrid: true
rerank: true
kb: true
tools: read_file
default: false
---

（正文：注入系统提示词的流程与规范）
```

放进去下次启动就生效，`GET /api/skills` 能看到。

### 实测

| 问题 | 路由结果 | 检索表现 |
| --- | --- | --- |
| 位置编码在 Transformer 里起什么作用？ | 检索与查询（关键词"作用"） | 改写为"位置编码在 Transformer 模型中起什么作用？"，扩展 2 条查询，召回 4 段，回答引用 `[1][2]` |
| 最近有什么 AI 新闻？ | 联网搜索（关键词"新闻、最近"） | 知识库关闭、召回 0 段；工具不可用时如实说"无法获取实时信息" |

### 知识库检索不到时自动存笔记（`ai-agent` 技能）

`note-on-empty: true` 的技能，在"知识库确实没有相关内容"时会走一条完整的工作流：

```
问题命中 AI Agent 技能
  → 检索知识库，最相近段落也低于相关性下限（0.55）
  → 不把不相关段落塞进上下文（避免模型硬凑引用）
  → 注入指令：用自身知识详细回答 + 调用 write_note 存笔记
  → 模型作答 → 宿主提取技术名词 → 弹确认框 → 写入 data/notes/
```

实测「ReAct 框架是怎么工作的？」：

| 环节 | 结果 |
| 路由 | `ai-agent`（关键词命中 ReAct） |
| 知识库召回 | 0 段（低于相关性下限，已清空） |
| 答案 | 872 字的 ReAct 讲解（工作机制、与链式调用的对比表） |
| 笔记 | `data/notes/ReAct.md`，标题「ReAct」，正文 = 回答全文 |

**为什么要宿主兜底**：第一版完全靠提示词要求模型"回答完记得调 write_note"，实测 qwen-plus **答完就结束了，一次都没调**。现在改成宿主在答案生成后自己提取技术名词并调用 `write_note`（写操作仍然弹确认框）——模型愿意调就自己调（宿主检测到就跳过），不愿意调也不会漏。

标题提取单独一次小模型调用（`extractNoteTerm`），失败时退回"去掉疑问词的启发式标题"，保证笔记总能存下来。

### 一条血泪教训

早期版本里，`web-search` 技能要求的 MCP 工具没起来时，模型会**编造"GPT-5 发布"这类假新闻并伪造出处**——因为它以为自己在用工具，实际上下文里什么都没有。

现在加了硬约束：技能声明了工具但工具不可用时，往上下文里注入"当前没有可用搜索工具，不要编造最新消息、不要虚构出处或链接"，模型改为如实拒绝。这类"工具缺失时的静默降级"是最容易被忽略的坑。
