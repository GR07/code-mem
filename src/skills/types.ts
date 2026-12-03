/**
 * Skill（技能包）的定义。
 *
 * 一个技能 = 一段 Markdown 提示词 + 一组行为开关：
 * - 提示词告诉模型"在这个场景下该怎么做事"；
 * - 开关决定这次检索用什么策略（查询改写 / 混合检索 / 重排 / 要不要查知识库 / 能用哪些工具）。
 *
 * 技能按场景动态加载：先用问题去匹配技能的 intents，命中才把它的提示词塞进上下文。
 */

/** 检索相关开关（对应"检索与查询类 Skill"的四项能力）。 */
export interface SkillRetrieval {
  /** 查询重写与扩展（含多查询合并） */
  rewrite: boolean
  /** 混合检索：向量 + BM25 */
  hybrid: boolean
  /** 重排序：对召回结果再打分 */
  rerank: boolean
  /** 是否检索知识库 */
  kb: boolean
}

export interface SkillDefinition {
  id: string
  name: string
  /** 一句话说明技能干什么 */
  description: string
  /** 命中这些词就路由到本技能 */
  intents: string[]
  retrieval: SkillRetrieval
  /** 可用工具白名单；空数组表示不限制 */
  tools: string[]
  /**
   * 知识库检索不到相关内容时，是否要求模型"详细回答 + 用 write_note 存成笔记"。
   * 由宿主在上下文里注入具体指令，模型负责调用工具。
   */
  noteOnEmpty: boolean
  /** 是否是默认技能（没命中任何意图时用它） */
  isDefault: boolean
  /** 技能正文（注入系统提示词） */
  body: string
  /** 源文件，便于排查 */
  source: string
}

/** 路由结果。 */
export interface SkillRoute {
  skill: SkillDefinition
  /** 命中原因，展示给用户 */
  reason: string
  /** 命中的关键词 */
  matched: string[]
}
