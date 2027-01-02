/**
 * F8 · MCP 桥接网关：登记制 + 工具桥接 + 崩溃隔离 + 凭据门
 *
 * 口径（《系统设计》M5 / 冻结决策① / 安全设计 T3 域）：
 *  - serverId 登记制：运行期不接受未登记连接（A050001）；Python 侧仅工具供给方，无 ctx 级 API
 *  - 工具桥接为一等 ToolDefinition：declaredSideEffect 未声明按 write 最高约束（T-22）
 *  - 调用过三权限审批门（与其他工具同一审批门，无旁路——US-6 AC3）
 *  - Server 崩溃/超时 → BD-02 整体标记不可用，不传导进内核主链路（US-6 AC4）
 *  - McpServerConfig.env 禁明文密钥（疑似凭据模式即拒绝，sk- 前缀等——§3.2.5 传参禁忌）
 *  - 传输抽象：stdio 真实通道（JSON-RPC over 换行分隔 JSON）/ in-process 测试通道
 *
 * 1.8（D-29 W3C traceparent client 侧注入）：callTool 加法 opts.traceparent → params._meta
 * （MCP `_meta` 保留扩展点——未知键对端忽略，加法无害）；仅 otel 显式开且 client span 存活时
 * 非空（trace.ts mcpToolSpan）——**缺省不注入，JSON-RPC 字节面不变**；tools/list 不注入
 * （注册期无 span 上下文，登记）。解析/校验归 trace.ts（parseTraceparent fail-open），本层原样透传。
 *
 * 1.9（D-32 远程 MCP 头通道）：callTool 把 opts.traceparent 加法透传给 transport.send 第二参——
 * 载体由传输层自选（HTTP 通道注入 `traceparent` 请求头〔W3C Trace Context 惯例〕；stdio 通道
 * 忽略 opts，`params._meta` 载体不变）。`_meta` 注入口径一字节不动——otel 开时 HTTP 请求
 * 双载体同值（头为主消费面，登记）；otel 关时双载体零注入（头面与字节面不变）。
 *
 * 2027-01-02（AT-2，九篇裁决 AT-Q2 = A）：sideEffect 标准来源 = MCP 规范 `annotations`（真实 server 发
 * annotations、不发 CAR 内部顶层 sideEffect，此前几乎全部塌缩到 write 缺省）。解析优先级：
 *   1. t.sideEffect（CAR 内部字段，既有，兼容保留——仅 'readonly' / 'write' 为有效声明）
 *   2. annotations.destructiveHint === true → 'write'（升档信号优先于只读降档，矛盾声明 fail-closed）
 *   3. annotations.readOnlyHint === true   → 'readonly'
 *   4. 缺席 / 不可解析 → 'write'（T-22 最高约束，逐字节不变）
 * 另透传 destructiveHint:true（McpToolDefinition.destructiveHint 加法字段——供宿主决策点升档
 * 〔恒逐次人审，AT-Q4〕；非 true 不落键，无 annotations 的 server 工具定义对象逐字节不变）。
 * annotations 是 server 自述（可误标）——只读降档不松动任何缺省：只读策略下是否放行维持全拒（AT-Q3 = B）。
 */
export interface JsonRpcRequest { jsonrpc: '2.0'; id: number; method: string; params?: unknown }
export interface JsonRpcResponse { jsonrpc: '2.0'; id: number; result?: unknown; error?: { code: number; message: string } }

/**
 * 客户端传输（CAR → MCP Server 方向）。M3-S11 双向分层：本接口为 client 侧对偶；
 * server 侧（宿主 → CAR）见 src/host/hostGateway.ts 的 ServerTransport。
 * 1.9-D32：send 加法可选第二参 opts（既有 `send(req)` 实现结构兼容零改动）。
 */
export interface ClientTransport {
  send(req: JsonRpcRequest, opts?: { traceparent?: string }): Promise<JsonRpcResponse>
  /** 进程/通道存活状态 */
  alive(): boolean
  /** 主动终止 */
  close(): void
}

/** M1 兼容别名（M2 代码零改动；M4 评估移除） */
export type McpTransport = ClientTransport

/**
 * 服务端传输对偶（宿主 → CAR 方向，M3 多宿主）：宿主作为 MCP client 调用 CAR 暴露的 tool 面。
 * 与 ClientTransport 语义对偶：CAR 不主动 send，仅响应 method 调用。
 */
export interface ServerTransport {
  /** 宿主到达的 JSON-RPC 方法调用（由 HostGateway 分发到 10 tool 注册表） */
  onRequest(method: string, params: unknown): Promise<JsonRpcResponse>
  alive(): boolean
  close(): void
}

/** 疑似明文凭据检测（§3.2.5：env 值出现 sk- 等前缀即拒绝） */
export function containsPlaintextCredential(env: Record<string, string>): string | null {
  const patterns = [/^sk-/, /^ghp_/, /^xox[bap]-/, /^AKIA/]
  for (const [k, v] of Object.entries(env)) {
    if (patterns.some(p => p.test(v))) return `env "${k}" looks like a plaintext credential（经 M8 凭据门注入，禁止明文透传）`
  }
  return null
}

export interface McpServerConfig {
  serverId: string
  transport: ClientTransport
  /** 启动环境变量（禁明文凭据，凭据经 M8 凭据门运行时注入） */
  env?: Record<string, string>
}

/** MCP 规范 tool 对象的 annotations（server 自述提示，全部可选；AT-2 消费 readOnlyHint / destructiveHint） */
export interface McpToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/**
 * AT-2 · 声明优先级单点（纯函数）：内部 sideEffect > destructiveHint 升档 > readOnlyHint 降档 > write。
 * 严格布尔（`=== true`）——字符串 "true" 等真值垃圾不认；内部字段仅 'readonly' / 'write' 为有效声明。
 */
export function resolveDeclaredSideEffect(t: { sideEffect?: unknown; annotations?: unknown }): 'readonly' | 'write' {
  if (t.sideEffect === 'readonly' || t.sideEffect === 'write') return t.sideEffect
  const ann = (t.annotations ?? null) as Partial<McpToolAnnotations> | null
  if (ann?.destructiveHint === true) return 'write'
  if (ann?.readOnlyHint === true) return 'readonly'
  return 'write'
}

export interface McpToolDefinition {
  serverId: string
  name: string
  description?: string
  /** 未声明按 write 最高约束（T-22：安全默认） */
  declaredSideEffect?: 'readonly' | 'write'
  /** AT-2：annotations.destructiveHint === true 的升档信号（仅 true 落键；宿主决策点据此禁会话级放行） */
  destructiveHint?: boolean
  /** 工具入参 JSON Schema（MCP tools/list 原样捕获，M5 DEC-4 深度参数渲染消费源） */
  inputSchema?: unknown
}

export class McpGateway {
  #servers = new Map<string, McpServerConfig>()
  #tools = new Map<string, McpToolDefinition & { serverId: string }>()
  #unavailable = new Set<string>()
  #nextId = 1

  /** 登记并连接：拉起后发现工具并注册进能力矩阵（加载报告可见） */
  async register(cfg: McpServerConfig): Promise<McpToolDefinition[]> {
    if (this.#servers.has(cfg.serverId)) {
      throw new Error(`CAR-E-MCP: serverId "${cfg.serverId}" already registered（登记制：重复注册显式报错）`)
    }
    const cred = cfg.env ? containsPlaintextCredential(cfg.env) : null
    if (cred) throw new Error(`CAR-E-MCP: ${cred}`)
    this.#servers.set(cfg.serverId, cfg)
    const res = await cfg.transport.send({ jsonrpc: '2.0', id: this.#nextId++, method: 'tools/list' })
    const tools = (res.result as { tools: Array<{ name: string; description?: string; sideEffect?: unknown; annotations?: unknown; inputSchema?: unknown }> }).tools
    for (const t of tools) {
      // T-22：未声明 sideEffect 按 write 最高约束收敛（安全默认，注册时强制）
      // AT-2：解析走 resolveDeclaredSideEffect 单点（内部字段 > annotations 升档 > 降档 > write）
      const destructive = ((t.annotations ?? null) as Partial<McpToolAnnotations> | null)?.destructiveHint === true
      this.#tools.set(`${cfg.serverId}:${t.name}`, {
        serverId: cfg.serverId, name: t.name, description: t.description,
        declaredSideEffect: resolveDeclaredSideEffect(t),
        ...(destructive ? { destructiveHint: true } : {}),
        inputSchema: t.inputSchema,
      })
    }
    return [...this.#tools.values()].filter(t => t.serverId === cfg.serverId)
  }

  /** 能力矩阵视图（加载报告用） */
  listTools(): McpToolDefinition[] { return [...this.#tools.values()] }

  isAvailable(serverId: string): boolean { return this.#servers.has(serverId) && !this.#unavailable.has(serverId) }

  /** 调用：走统一权限/审计链路（无旁路）；结果回填日志前必经 redact（调用方职责） */
  async callTool(serverId: string, tool: string, args: Record<string, unknown>, opts: { timeoutMs?: number; /** 1.8-D29：W3C traceparent（otel 显式开且 client span 存活时非空；缺省不注入 _meta） */ traceparent?: string } = {}): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const cfg = this.#servers.get(serverId)
    if (!cfg) throw new Error('CAR-A050001: unregistered MCP connection rejected（登记制）')
    if (this.#unavailable.has(serverId)) {
      // BD-02：崩溃/超时整体标记不可用——显式错误结果，不抛异常不阻断主链路
      return { ok: false, error: `MCP server "${serverId}" unavailable (BD-02)` }
    }
    const key = `${serverId}:${tool}`
    if (!this.#tools.has(key)) return { ok: false, error: `unknown tool "${tool}" on "${serverId}"` }
    try {
      const res = await Promise.race([
        // 1.9-D32：traceparent 加法透传第二参（载体归传输层——HTTP 头 / stdio 忽略）；
        // `_meta` 注入 1.8-D29 口径不动（otel 开 = 双载体同值）
        cfg.transport.send({
          jsonrpc: '2.0', id: this.#nextId++, method: 'tools/call',
          params: { name: tool, arguments: args, ...(opts.traceparent ? { _meta: { traceparent: opts.traceparent } } : {}) },
        }, opts.traceparent ? { traceparent: opts.traceparent } : undefined),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('mcp timeout')), opts.timeoutMs ?? 30_000)),
      ])
      return { ok: true, result: (res as JsonRpcResponse).result }
    } catch (e) {
      // BD-02：崩溃/超时 → 整体不可用（不静默：错误事件由调用方落审计日志）
      this.#unavailable.add(serverId)
      return { ok: false, error: `MCP call failed, server marked unavailable (BD-02): ${String(e)}` }
    }
  }
}
