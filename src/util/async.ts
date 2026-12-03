/**
 * 异步工具：并发限流、指数退避重试。
 *
 * 向量化是典型的"网络 IO + 限流敏感"场景：并发太高会 429，太低又会把
 * 建库时间拉长，所以这两个小工具是整个入库流程的基础设施。
 */

import { log } from './log.ts'

/** 等待指定毫秒。 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 以固定并发度执行异步任务，保持输入顺序。
 *
 * @param items 输入数组
 * @param limit 最大并发数（>=1）
 * @param worker 处理单个元素的函数
 * @returns 与输入同序的结果数组
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))

  async function run(): Promise<void> {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await worker(items[index] as T, index)
    }
  }

  await Promise.all(Array.from({ length: size }, run))
  return results
}

export interface RetryOptions {
  /** 总尝试次数（含首次），默认 4 */
  attempts?: number
  /** 首次等待毫秒，之后翻倍，默认 800 */
  baseDelayMs?: number
  /** 最多等待毫秒，默认 8000 */
  maxDelayMs?: number
  /** 返回 true 表示该错误值得重试；默认对 429/5xx/网络错误重试 */
  shouldRetry?: (error: unknown) => boolean
  /** 每次重试前的回调，用于日志 */
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void
}

/** 判断错误是否可重试：限流、服务端错误、网络抖动。 */
export function isRetryable(error: unknown): boolean {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status?: unknown }).status
      : undefined
  if (typeof status === 'number') return status === 429 || status >= 500
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  if (typeof code === 'string') {
    return ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN'].includes(code)
  }
  return false
}

/**
 * 带指数退避的重试包装。
 *
 * @param fn 需要重试的异步函数
 * @param options 重试策略
 * @returns fn 的返回值
 */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 4
  const baseDelayMs = options.baseDelayMs ?? 800
  const maxDelayMs = options.maxDelayMs ?? 8000
  const shouldRetry = options.shouldRetry ?? isRetryable

  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (attempt === attempts || !shouldRetry(error)) throw error
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
      const jitter = Math.random() * 0.2 * delay
      options.onRetry?.(error, attempt, delay + jitter)
      log.debug(`重试第 ${attempt} 次，${Math.round(delay + jitter)}ms 后再试`)
      await sleep(delay + jitter)
    }
  }
  throw lastError
}
