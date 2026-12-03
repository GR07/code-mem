/**
 * 检索器工厂：按配置选择本地索引或百炼云端知识库。
 */

import type { AppConfig } from '../config.ts'
import type { ChatModel } from '../llm/chat.ts'
import type { Embedder } from '../llm/embedder.ts'
import type { VectorIndex } from '../store/vector-index.ts'
import type { Bm25Index } from './bm25.ts'
import type { Retriever } from './types.ts'
import { BailianRetriever } from './bailian-retriever.ts'
import { LocalRetriever } from './local-retriever.ts'

export interface RetrieverDeps {
  index?: VectorIndex
  embedder?: Embedder
  bm25?: Bm25Index
  chat?: ChatModel
}

/**
 * 创建检索器。
 *
 * @param config 应用配置
 * @param deps 本地检索所需依赖（百炼模式下忽略）
 * @returns 检索器实例
 * @throws 本地模式下缺少索引/向量化器/BM25 索引时
 */
export function createRetriever(config: AppConfig, deps: RetrieverDeps): Retriever {
  if (config.retriever === 'bailian') {
    return new BailianRetriever({ bailian: config.bailian, apiKey: config.apiKey })
  }
  if (!deps.index || !deps.embedder || !deps.bm25) {
    throw new Error('本地检索需要已加载的索引、向量化器与 BM25 索引，请先执行 npm run ingest。')
  }
  return new LocalRetriever({
    index: deps.index,
    embedder: deps.embedder,
    bm25: deps.bm25,
    chat: deps.chat,
    config,
  })
}
