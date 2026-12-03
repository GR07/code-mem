/**
 * 宿主工具注册表 + 与 MCP 工具的统一工具箱。
 *
 * 对模型来说只有一份工具列表；对执行层来说，两类工具走不同的路：
 * - 宿主工具：本进程内执行（先做参数校验）；
 * - MCP 工具：转发给外部服务器（同样先做参数校验）。
 *
 * 校验放在宿主侧的好处：模型传错参数时不会被真的执行，而是把错误原因回传给它，
 * 让它自己改正后重试。
 */

import type { McpRegistry } from '../mcp/registry.ts'
import type { McpResource } from '../mcp/protocol.ts'
import type { ToolDefinition } from '../llm/chat.ts'
import type { HostTool, ToolContext } from './types.ts'
import { validateArguments } from './validate.ts'

export interface ToolCallOutcome {
  ok: boolean
  text: string
  /** 来源：MCP 服务器名，或 host */
  server: string
  tool: string
  /** 参数校验失败（错误已写进 text，可以直接回传给模型） */
  invalid?: boolean
}

/** 工具箱对外暴露的工具来源，用于提示词与界面展示。 */
export interface ToolSource {
  name: string
  kind: 'mcp' | 'host'
  status: 'connected' | 'error' | 'disabled'
  tools: Array<{ name: string; qualifiedName: string; description: string; write?: boolean }>
  resources: McpResource[]
  error?: string
}

export class HostToolRegistry {
  private readonly tools = new Map<string, HostTool>()

  constructor(tools: readonly HostTool[] = []) {
    for (const tool of tools) this.register(tool)
  }

  /** 注册一个工具；重名直接报错，避免悄悄覆盖。 */
  register(tool: HostTool): void {
    if (this.tools.has(tool.name)) throw new Error(`宿主工具重名：${tool.name}`)
    this.tools.set(tool.name, tool)
  }

  get(name: string): HostTool | undefined {
    return this.tools.get(name)
  }

  all(): HostTool[] {
    return [...this.tools.values()]
  }

  get size(): number {
    return this.tools.size
  }
}

export class Toolbox {
  private readonly deps: { mcp?: McpRegistry; host: HostToolRegistry }
  /** 工具白名单；undefined 表示不限制 */
  private readonly allow: readonly string[] | undefined

  constructor(deps: { mcp?: McpRegistry; host: HostToolRegistry }, allow?: readonly string[]) {
    this.deps = deps
    this.allow = allow
  }

  private get mcp(): McpRegistry | undefined {
    return this.deps.mcp
  }

  private get host(): HostToolRegistry {
    return this.deps.host
  }

  /**
   * 生成一个只暴露白名单工具的副本（技能可以用它限定能调哪些工具）。
   *
   * @param names 允许的工具名
   * @returns 新的工具箱
   */
  subset(names: readonly string[]): Toolbox {
    return new Toolbox(this.deps, names)
  }

  /** 过滤后的工具定义。 */
  private included(name: string): boolean {
    return this.allow === undefined || this.allow.includes(name)
  }

  /** 给模型看的工具定义（宿主工具 + MCP 工具）。 */
  get tools(): ToolDefinition[] {
    const hostTools: ToolDefinition[] = this.host
      .all()
      .filter((tool) => this.included(tool.name))
      .map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.write === true ? `${tool.description}（写操作，需用户确认）` : tool.description,
          parameters: tool.parameters,
        },
      }))
    return [...hostTools, ...(this.mcp?.tools ?? []).filter((tool) => this.included(tool.function.name))]
  }

  /** 是否有任何可用工具。 */
  get hasTools(): boolean {
    return this.tools.length > 0
  }

  /** 工具来源（用于提示词说明与 /api/mcp 展示）。 */
  get sources(): ToolSource[] {
    const host: ToolSource | null =
      this.host.size === 0
        ? null
        : {
            name: 'builtin',
            kind: 'host',
            status: 'connected',
            tools: this.host.all().map((tool) => ({
              name: tool.name,
              qualifiedName: tool.name,
              description: tool.description,
              write: tool.write === true,
            })),
            resources: [],
          }

    const mcp: ToolSource[] = (this.mcp?.status ?? []).map((server) => ({
      name: server.name,
      kind: 'mcp' as const,
      status: server.status,
      tools: server.tools,
      resources: server.resources,
      error: server.error,
    }))

    return host === null ? mcp : [host, ...mcp]
  }

  /** 这个工具是否属于写操作（需要用户确认）。 */
  needsConfirmation(name: string): boolean {
    return this.host.get(name)?.write === true
  }

  /**
   * 执行一次工具调用：先校验参数，再分发到宿主或 MCP。
   *
   * @param name 工具名（宿主工具为裸名，MCP 工具为 `服务器__工具`）
   * @param args 模型传入的参数
   * @param context 执行上下文
   * @returns 调用结果；参数不合法时 `invalid` 为 true，错误信息可直接回传给模型
   */
  async call(name: string, args: Record<string, unknown>, context: ToolContext = {}): Promise<ToolCallOutcome> {
    if (!this.included(name)) {
      return {
        ok: false,
        server: '',
        tool: name,
        text: `当前技能不允许调用工具 ${name}。可用工具：${this.tools.map((tool) => tool.function.name).join('、') || '（无）'}`,
      }
    }

    const hostTool = this.host.get(name)
    if (hostTool) {
      const validation = validateArguments(hostTool.parameters, args)
      if (!validation.ok) {
        return {
          ok: false,
          invalid: true,
          server: 'host',
          tool: name,
          text: `参数校验失败：${validation.errors.join('；')}。请按 schema 修正后重试。`,
        }
      }
      try {
        const result = await hostTool.handler(args, context)
        return { ok: result.ok, server: 'host', tool: name, text: result.text }
      } catch (error) {
        return {
          ok: false,
          server: 'host',
          tool: name,
          text: `执行失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    if (this.mcp) {
      const definition = this.mcp.tools.find((tool) => tool.function.name === name)
      if (definition) {
        const validation = validateArguments(definition.function.parameters, args)
        if (!validation.ok) {
          return {
            ok: false,
            invalid: true,
            server: name.split('__')[0] ?? '',
            tool: name,
            text: `参数校验失败：${validation.errors.join('；')}。请按 schema 修正后重试。`,
          }
        }
      }
      const outcome = await this.mcp.call(name, args)
      return { ok: outcome.ok, text: outcome.text, server: outcome.server, tool: outcome.tool }
    }

    return {
      ok: false,
      server: '',
      tool: name,
      text: `没有名为 ${name} 的工具。可用工具：${this.tools.map((tool) => tool.function.name).join('、') || '（无）'}`,
    }
  }
}
