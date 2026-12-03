/**
 * 检索层的公共接口。
 *
 * 有两个实现：本地索引（自建 RAG）与百炼云端知识库（对照/兜底）。
 * 上层只看这个接口，所以切换后端不需要改生成与引用逻辑。
 */

/** 单次检索的可选参数。 */
import type { Hit } from '../types.ts'

/** 单次检索的可选参数。 */
export interface RetrieveOptions {
  /** 最终返回条数，默认取配置里的 topK */
  topK?: number
  /** 是否做一次 LLM 重排，默认取配置 */
  rerank?: boolean
  /** 覆盖检索模式：dense 只用向量，hybrid 向量 + 关键词 */
  mode?: 'dense' | 'hybrid'
  signal?: AbortSignal
}

/** 检索器：给定问题，返回按相关性排序的片段。 */
export interface Retriever {
  /** 名称，会写进答案统计与前端展示 */
  readonly name: string
  /**
   * 检索。
   *
   * @param question 用户问题
   * @param options 条数、是否重排、中止信号
   * @returns 命中列表，按相关性降序
   */
  search(question: string, options?: RetrieveOptions): Promise<Hit[]>
}
