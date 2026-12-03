/**
 * 引用解析与参考文献映射。
 *
 * 模型输出的 [n] 不能直接信：它可能引用不存在的编号（幻觉），也可能顺序混乱。
 * 这里做三件事：
 * 1. 校验编号是否落在实际提供的片段范围内，非法的直接剔除并记录；
 * 2. 按"首次出现顺序"重新编号，保证前端拿到的 1..n 是连续且有序的；
 * 3. 把编号映射回片段的文档名、位置、原文，形成可点击的参考文献。
 */

import type { Hit, Reference, RetrievedDoc } from '../types.ts'
import { truncate } from '../util/text.ts'

const CITATION = /\[(\d{1,3})\]/g

export interface ParsedAnswer {
  /** 重编号后的答案文本（非法编号已被移除） */
  text: string
  /** 被引用的原始编号，按首次出现顺序排列 */
  citedIndices: number[]
  /** 被剔除的非法编号 */
  droppedIndices: number[]
}

/**
 * 解析答案中的引用标记。
 *
 * @param answer 模型原文
 * @param maxIndex 已提供片段的最大编号（等于片段数量）
 * @returns 重编号后的文本与编号列表
 */
export function parseCitations(answer: string, maxIndex: number): ParsedAnswer {
  const citedIndices: number[] = []
  const droppedIndices: number[] = []
  const mapping = new Map<number, number>()

  const text = answer
    .replace(CITATION, (whole, digits: string) => {
      const original = Number(digits)
      if (!Number.isInteger(original) || original < 1 || original > maxIndex) {
        droppedIndices.push(original)
        return ''
      }
      let next = mapping.get(original)
      if (next === undefined) {
        citedIndices.push(original)
        next = citedIndices.length
        mapping.set(original, next)
      }
      return `[${next}]`
    })
    // 去掉编号后留下的多余空格，以及"标点前多一个空格"的情况
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([，。；：、！？）])/g, '$1')
    .trim()

  return { text, citedIndices, droppedIndices }
}

/**
 * 把被引用的原始编号映射成参考文献。
 *
 * @param citedIndices 首次出现顺序的原始编号
 * @param hits 实际进入提示词的片段
 * @returns 编号连续的参考文献数组
 */
export function buildReferences(citedIndices: readonly number[], hits: readonly Hit[]): Reference[] {
  const references: Reference[] = []
  citedIndices.forEach((original, position) => {
    const hit = hits[original - 1]
    if (!hit) return
    references.push({
      index: position + 1,
      chunkId: hit.chunk.chunkId,
      docTitle: hit.chunk.docTitle,
      sourcePath: hit.chunk.sourcePath,
      locatorLabel: hit.chunk.locatorLabel,
      snippet: truncate(hit.chunk.text.replace(/[ \t]+/g, ' '), 260),
      score: hit.score,
      scoreLabel: formatScore(hit),
      kind: hit.kind ?? 'document',
    })
  })
  return references
}

/**
 * 把检索命中转成前端展示用的记录。
 *
 * @param hits 实际进入提示词的片段
 * @param citedSet 被引用的原始编号集合
 * @returns 带 cited 标记的展示列表
 */
export function toRetrievedDocs(hits: readonly Hit[], citedSet: ReadonlySet<number>): RetrievedDoc[] {
  return hits.map((hit, index) => ({
    chunkId: hit.chunk.chunkId,
    docId: hit.chunk.docId,
    docTitle: hit.chunk.docTitle,
    sourcePath: hit.chunk.sourcePath,
    locatorLabel: hit.chunk.locatorLabel,
    snippet: truncate(hit.chunk.text.replace(/[ \t]+/g, ' '), 260),
    score: hit.score,
    scoreLabel: formatScore(hit),
    cited: citedSet.has(index + 1),
    kind: hit.kind ?? 'document',
  }))
}

/** 把分数渲染成用户能理解的形式（相似度百分比 / RRF 分 / 重排分）。 */
export function formatScore(hit: Hit): string {
  const { dense, bm25, rerank } = hit.scores
  if (rerank !== undefined) return `重排 ${rerank.toFixed(1)}/10`
  if (dense !== undefined && bm25 !== undefined) {
    return `向量 ${(dense * 100).toFixed(0)}% · 关键词 ${bm25.toFixed(1)}`
  }
  if (dense !== undefined) return `相似度 ${(dense * 100).toFixed(0)}%`
  if (bm25 !== undefined) return `关键词 ${bm25.toFixed(1)}`
  return `分数 ${hit.score.toFixed(3)}`
}
