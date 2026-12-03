/**
 * OpenAI 兼容客户端工厂。
 *
 * 百炼的 compatible-mode 与 OpenAI 接口一致，所以直接用官方 SDK，
 * 只需要换 baseURL 和模型名，省掉手写 HTTP 与重试。
 */

import OpenAI from 'openai'
import type { AppConfig } from '../config.ts'

/**
 * 创建 OpenAI 兼容客户端。
 *
 * 默认用配置里的 `apiKey` / `baseUrl`（百炼）；传 `overrides` 可以为生成模型
 * 单独指定另一套端点与密钥（例如向量用百炼、生成用 DeepSeek）。
 *
 * `maxRetries` 设为 0：重试逻辑集中在 `withRetry`，避免 SDK 与业务层各重试一次
 * 导致实际请求数翻倍、限流更严重。
 *
 * @param config 应用配置，用到 apiKey 与 baseUrl
 * @param overrides 可选的端点/密钥覆盖
 * @returns OpenAI SDK 实例
 */
export function createClient(config: AppConfig, overrides: { apiKey?: string; baseUrl?: string } = {}): OpenAI {
  return new OpenAI({
    apiKey: overrides.apiKey ?? config.apiKey,
    baseURL: overrides.baseUrl ?? config.baseUrl,
    maxRetries: 0,
    timeout: 60_000,
  })
}
