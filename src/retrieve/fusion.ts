/**
 * 倒数排名融合（Reciprocal Rank Fusion, RRF）。
 *
 * 向量相似度是余弦值（0–1），BM25 分数是无上界的实数，两者不能直接相加或比较。
 * RRF 只使用排名：score = Σ weight / (k + rank)，因此对不同打分体系都成立，
 * 是混合检索最常用的融合方式。
 */

import type { Chunk } from '../types.ts'

export interface RankedItem {
  chunk: Chunk
}

export interface FusedHit {
  chunk: Chunk
  score: number
  /** 各路召回中的原始排名（从 1 开始），用于调试与展示 */
  ranks: Record<string, number>
}

export interface FusionOptions {
  /** RRF 的平滑常数，常用 60 */
  k?: number
  /** 各路权重，顺序与 lists 一致 */
  weights?: readonly number[]
}

/**
 * 融合多路召回结果。
 *
 * @param lists 若干条已排序的召回列表（每条内部按相关性降序）
 * @param names 与 lists 一一对应的名字，如 ['dense', 'bm25']
 * @param options 融合参数
 * @returns 融合后的命中，按分数降序
 */
export function fuseRankedLists(
  lists: readonly (readonly RankedItem[])[],
  names: readonly string[],
  options: FusionOptions = {},
): FusedHit[] {
  const k = options.k ?? 60
  const merged = new Map<string, FusedHit>()

  lists.forEach((list, listIndex) => {
    const weight = options.weights?.[listIndex] ?? 1
    const name = names[listIndex] ?? `list${listIndex}`

    list.forEach((item, position) => {
      const rank = position + 1
      const added = (weight * 1) / (k + rank)
      const existing = merged.get(item.chunk.chunkId)
      if (existing) {
        existing.score += added
        existing.ranks[name] = rank
        return
      }
      merged.set(item.chunk.chunkId, {
        chunk: item.chunk,
        score: added,
        ranks: { [name]: rank },
      })
    })
  })

  return [...merged.values()].sort((a, b) => b.score - a.score)
}
