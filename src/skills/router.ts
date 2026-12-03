/**
 * 技能路由：判断当前问题该用哪个技能。
 *
 * 两种模式：
 * - keyword（默认）：用技能声明的 intents 做关键词匹配，零成本、可解释；
 * - llm：把候选技能交给模型判断，适合意图相近、关键词区分度低的场景（多一次调用）。
 *
 * 两种模式都保证"一定有结果"：匹配不到就走默认技能，不会出现"没有技能"的空转。
 */

import type { ChatModel } from '../llm/chat.ts'
import { parseLooseJson } from '../util/json.ts'
import { log } from '../util/log.ts'
import type { SkillRegistry } from './loader.ts'
import type { SkillDefinition, SkillRoute } from './types.ts'

export type RouterMode = 'keyword' | 'llm'

export interface RouterOptions {
  registry: SkillRegistry
  /** llm 模式需要模型 */
  chat?: ChatModel
  mode: RouterMode
  signal?: AbortSignal
}

/** 关键词匹配打分：命中的意图越长越具体，权重越高。 */
function scoreByKeywords(question: string, skill: SkillDefinition): { score: number; matched: string[] } {
  const matched: string[] = []
  let score = 0
  for (const intent of skill.intents) {
    if (intent.length > 0 && question.includes(intent)) {
      matched.push(intent)
      score += intent.length >= 3 ? 2 : 1
    }
  }
  return { score, matched }
}

export class SkillRouter {
  private readonly registry: SkillRegistry
  private readonly chat: ChatModel | undefined
  private readonly mode: RouterMode

  constructor(options: RouterOptions) {
    this.registry = options.registry
    this.chat = options.chat
    this.mode = options.mode
  }

  /**
   * 给问题选一个技能。
   *
   * @param question 用户问题
   * @returns 路由结果；没有任何技能时返回 null
   */
  async route(question: string, signal?: AbortSignal): Promise<SkillRoute | null> {
    const skills = this.registry.all()
    if (skills.length === 0) return null

    if (this.mode === 'llm' && this.chat !== undefined) {
      const byLlm = await this.routeByLlm(question, skills, signal)
      if (byLlm) return byLlm
    }
    return this.routeByKeywords(question, skills)
  }

  /** 关键词路由（也是 llm 失败时的兜底）。 */
  private routeByKeywords(question: string, skills: readonly SkillDefinition[]): SkillRoute {
    let best: { skill: SkillDefinition; score: number; matched: string[] } | null = null

    for (const skill of skills) {
      const { score, matched } = scoreByKeywords(question, skill)
      if (score === 0) continue
      if (best === null || score > best.score) best = { skill, score, matched }
    }

    if (best !== null) {
      return {
        skill: best.skill,
        reason: `关键词命中：${best.matched.join('、')}`,
        matched: best.matched,
      }
    }

    const fallback = skills.find((skill) => skill.isDefault === true) ?? skills[0]
    return { skill: fallback as SkillDefinition, reason: '没有命中特定意图，使用默认技能', matched: [] }
  }

  /** 让模型在候选技能里挑。 */
  private async routeByLlm(
    question: string,
    skills: readonly SkillDefinition[],
    signal?: AbortSignal,
  ): Promise<SkillRoute | null> {
    if (!this.chat) return null
    const catalog = skills
      .map((skill) => `- ${skill.id}：${skill.name}。${skill.description}（适用意图：${skill.intents.join('、')}）`)
      .join('\n')

    try {
      const completion = await this.chat.complete(
        [
          {
            role: 'system',
            content:
              '你是技能路由器。根据用户问题从候选技能里选一个最合适的。\n' +
              '只输出 JSON：{"skill":"技能id","reason":"为什么选它"}，不要输出其它内容。\n\n' +
              `候选技能：\n${catalog}`,
          },
          { role: 'user', content: question },
        ],
        { json: true, temperature: 0, maxTokens: 200, signal },
      )
      const parsed = parseLooseJson<{ skill?: string; reason?: string }>(completion.text)
      const id = parsed?.skill
      const skill = typeof id === 'string' ? this.registry.find(id) : undefined
      if (!skill) return null
      return { skill, reason: parsed?.reason?.trim() || '模型路由', matched: [] }
    } catch (error) {
      log.warn(`技能路由失败，回退到关键词：${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
}
