/**
 * 宿主工具：不放 MCP 服务器、直接在项目里写个函数就能当工具用。
 *
 * 与 MCP 工具的区别只在"怎么执行"：MCP 走到外部服务器，宿主工具就在本进程里跑。
 * 对模型来说两者完全一样，都是 function calling。
 */

/** 工具执行结果。 */
export interface ToolResult {
  ok: boolean
  text: string
}

/** 工具执行上下文。 */
export interface ToolContext {
  /** 写入类工具被调用时，宿主会先问用户；这里拿到的是用户的决定 */
  signal?: AbortSignal
}

/** 一个宿主工具的定义。 */
export interface HostTool {
  /** 工具名，必须唯一，且不含 `__`（那个前缀留给 MCP 服务器名） */
  name: string
  description: string
  /** JSON Schema */
  parameters: Record<string, unknown>
  /** 是否属于写操作：需要用户确认后才执行 */
  write?: boolean
  /**
   * 执行函数。
   *
   * @param args 已通过 schema 校验的参数
   * @param context 执行上下文
   */
  handler: (args: Record<string, unknown>, context: ToolContext) => Promise<ToolResult>
}

/**
 * 定义工具（目前只是保留形状，方便以后加默认值/中间件）。
 *
 * @param tool 工具定义
 * @returns 同一个对象
 */
export function defineTool(tool: HostTool): HostTool {
  if (tool.name.includes('__')) {
    throw new Error(`宿主工具名不能包含 "__"（该前缀保留给 MCP 服务器）：${tool.name}`)
  }
  return tool
}
