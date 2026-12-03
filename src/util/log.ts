/**
 * 极简日志：分级 + 颜色 + 结构化附加字段。
 * 之所以不用 winston/pino：依赖越少越好，日志需求也只有这些。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

const COLOR: Record<LogLevel, string> = {
  debug: '\u001b[90m',
  info: '\u001b[36m',
  warn: '\u001b[33m',
  error: '\u001b[31m',
}
const RESET = '\u001b[0m'

let threshold = ORDER.info
const useColor = process.stdout.isTTY === true && process.env.NO_COLOR === undefined

/** 设置全局日志级别，低于该级别的日志会被丢弃。 */
export function setLogLevel(level: LogLevel): void {
  threshold = ORDER[level]
}

function emit(level: LogLevel, message: string, extra?: Record<string, unknown>): void {
  if (ORDER[level] < threshold) return
  const time = new Date().toTimeString().slice(0, 8)
  const tag = level.toUpperCase().padEnd(5)
  const head = useColor ? `${COLOR[level]}${tag}${RESET}` : tag
  let line = `${time} ${head} ${message}`
  if (extra && Object.keys(extra).length > 0) line += `  ${JSON.stringify(extra)}`
  if (level === 'warn' || level === 'error') console.error(line)
  else console.log(line)
}

export const log = {
  debug: (message: string, extra?: Record<string, unknown>) => emit('debug', message, extra),
  info: (message: string, extra?: Record<string, unknown>) => emit('info', message, extra),
  warn: (message: string, extra?: Record<string, unknown>) => emit('warn', message, extra),
  error: (message: string, extra?: Record<string, unknown>) => emit('error', message, extra),
}

/** 打印带缩进的分步进度，用于 `ingest` 这种长流程。 */
export function step(index: number, total: number, message: string): void {
  const prefix = `[${index}/${total}]`
  log.info(`${prefix.padEnd(8)}${message}`)
}
