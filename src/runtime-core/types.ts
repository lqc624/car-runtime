/**
 * M8 · 运行时底座共享 DTO（《系统设计》§3.2.M8.3 / §3.3.1 O-10/O-11/O-13/O-14）
 *
 * 口径：
 *  - LlmChunk.finishReason 为不可变透传（readonly 语义，ADR-001；vLLM #53269 教训 SR-17）——
 *    唯一信号源，禁止中间层改写/吞没；llm.ts 的流包装层对此做防御性断言；
 *  - LlmRequest.tools 含 declaredSideEffect（权限门依据；readonly 是 ADR-001 补错重试白名单前置）；
 *  - ToolDefinition 为 M8 共享 DTO（O-10）：M3 授权门/M5 MCP 网关/M8 模型请求三方复用；
 *    与 loop/stop.ts 的 ToolDef 分工——ToolDefinition 是声明面（进模型 schema），ToolDef 是执行面；
 *  - CredentialRef 不落明文（O-13）：ref 只含来源定位，值经 credentials.reveal 按需取用；
 *  - 规格外扩展字段（adapterId / error）以加法演进登记——与 hostRaw 同纪律，不改动规格最小集语义。
 */

/** 模型请求（Provider 无关） */
export interface LlmRequest {
  model: string
  messages: Array<{ role: 'system' | 'user' | 'assistant' | 'toolResult'; content: unknown }>
  /** 工具 schema（缓存失效因素：工具集合/模型切换/compaction，D3 §14.6） */
  tools: ToolDefinition[]
  maxTokens?: number
  metadata?: { sessionId: string; turnId: string; traceId: string }
  // —— 规格外加法扩展（登记：M8 收口文档 §4 / 1.4-S4）——
  /** 多适配器在册时显式路由；缺省用默认适配器 */
  adapterId?: string
  /** 1.4-S4（D-19）：turn 取消信号（runTurn 的 {aborted} 形态透传）——适配器在 attempt 前 /
   *  chunk 间隙检查；外部取消 ≠ 失败（不 retry、不产 error chunk，静默收口由 chatStep 抛 TurnAborted） */
  signal?: { aborted: boolean }
  /** 1.14-S1（K-MP-1 / D-39）：思考参数——适配器按家族映射（openai-compat = reasoning_effort；
   *  anthropic = thinking.budget_tokens）；**off / 缺席 = 不下发该字段**（字节面零痕迹，非「effort:none」）；
   *  模型思考档位（模型级思考如 R1）为宿主侧模型元数据事实源（桌面 models:meta），内核不做档位判断 */
  reasoning?: { effort: 'off' | 'low' | 'medium' | 'high' }
}

/** 工具调用流式增量（跨 chunk 聚合出完整 ToolCall） */
export interface ToolCallDelta {
  index?: number
  id?: string
  name?: string
  /** JSON 增量片段，聚合后整体 JSON.parse（半截 JSON 不解析——ADR-001 同纪律） */
  argumentsDelta?: string
}

/**
 * 1.23-W1（D-W1-1 / 《W-0 失败分类学对照审计》§5）：LLM 失败细类注册表——把 B080001 下压着的
 * 多形态失败拆到可对应处置动作的粒度（审计 F-W0-2）。**加法演进**：可选键，缺失 = 1.22 形态
 * 逐字节兼容。`transport-network` 从审计 8 类剔除（无独立产出点——网络失败只以 exhausted /
 * midbreak 到达消费面）；`unmapped-finish` / `provider-stream-error` 为实施中浮出的两形态增补。
 */
export type LlmErrorKind =
  | 'transport-4xx'
  | 'transport-exhausted'
  | 'stream-midbreak'
  | 'no-finish-reason'
  | 'refusal'
  | 'proto-invalid-args'
  | 'context-limit-suspect'
  | 'unmapped-finish'
  | 'provider-stream-error'
  /**
   * 1.27.8（请求时限面）：单请求整体时限到点——本地计时器中止；上游可达且仍在出流（不是连接真断，
   * 不与 stream-midbreak 混用）。已收到的内容照常保留；不建议原样重试（同参数必再撞线）。
   */
  | 'deadline-exceeded'
  /**
   * 1.27.8（请求时限面）：流中途停顿——首个字节之后连续 idleMs 无任何响应字节，本地中止（协议层
   * 仍可能健在）。网络抖动可重试。
   */
  | 'stream-stalled'

/**
 * 1.11-S1（D-33 / 计量设计 §3.1）：token 四分量归一化用量——跨 provider 可加总的库内口径
 * （§1.1：openai prompt_tokens 含 cached 必须减法归一；anthropic input_tokens 天然不含 cache）。
 * provider 原始 usage 整体存 providerRaw 供审计对拍（对拍恒以 provider_raw 为准）。
 */
export interface LlmUsage {
  /** 非缓存输入 token（归一化后） */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  /** openai 系无对应字段，恒 0（登记不估算） */
  cacheCreationTokens: number
  /** 实际请求模型（req.model） */
  model: string
  adapterId: string
  /** provider 原始 usage 对象（anthropic 为 messageStart/messageDelta 两原始片段） */
  providerRaw: unknown
  /**
   * 1.14-S3（K-MP-2b / D-41）：请求分段计量——仅采 provider 真实返回的分段事实（归一化后），
   * **无分段事实 = 不带键（禁静态估算，桌面色条退化单色不造假）**。v1 分段 = reasoningTokens
   * （openai completion_tokens_details.reasoning_tokens——K-MP-1 思考参数的计量配套，thinking
   * 输出细分；anthropic thinking 计入 output_tokens 无细分事实 → 缺省不带键，登记）。
   */
  segments?: { reasoningTokens?: number }
}

/** 流式块（finishReason 一经产生不可被任何中间层改写） */
export interface LlmChunk {
  delta?: string
  toolCallDelta?: ToolCallDelta
  finishReason?: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted'
  // —— 规格外加法扩展（登记：M8 收口文档 §4 / 计量设计 §3.1，1.11.0）——
  /** finishReason='error' 时的结构化原因（消费方落 turnEnd meta，不进模型消息流）；
   *  1.23-W1（D-W1-2）：+kind 失败细类（LlmErrorKind 注册表——B080001 一码多形态的分型标注） */
  error?: { code: string; message: string; kind?: LlmErrorKind }
  /** 1.11-S1（D-33）：每次请求最后一个 chunk 附带归一化用量；缺失 = provider 未回，禁补造 */
  usage?: LlmUsage
  // —— 1.21（R-TOKENHUB-1 / D-T1）thinking 捕获加法——anthropic SSE thinking 面捕获；
  // 禁改写（回传签名完整性 > 脱敏改写）；缺失 = provider 未发 thinking，禁补造
  /** thinking 块文本增量（content_block_delta.thinking_delta） */
  thinkingDelta?: string
  /** thinking 块签名增量（signature_delta——真 Anthropic thinking 块回传须携签名） */
  thinkingSignatureDelta?: string
  /** redacted_thinking 块 data 全文（content_block_start 单发；回传形态 {type:'redacted_thinking',data}） */
  thinkingRedacted?: string
  /** 1.22（D-B1 多块）：thinking 块开始信号（content_block_start type='thinking'，值为块 evt.index）——
   * 消费方（chatStep）以「累积非空时封板」判块边界；单块流亦发此信号，落链形态不受影响（单块 meta 无 blockIndex） */
  thinkingBlockStart?: number
}

/** Provider 适配器（ACL，C-02）：统一签名，消解 Provider 差异 */
export interface LlmAdapter {
  /** 如 openai-compat / anthropic */
  id: string
  chat(req: LlmRequest): AsyncIterable<LlmChunk>
}

/** 可逆注册句柄（dispose = Effect 回卷） */
export interface Disposable {
  dispose(): void
}

/** 共享工具声明 DTO（O-10；注册时构造，进模型请求 schema） */
export interface ToolDefinition {
  name: string
  description?: string
  /** JSON Schema 形态参数声明 */
  parameters?: unknown
  /** 副作用声明（必填——M5 网关 T-22 强制点同一口径：缺声明即 write） */
  declaredSideEffect: 'readonly' | 'write'
}

/** 凭据来源（§3.2.M8.3 字段表：env 需用户显式开启 fallback） */
export type CredentialSource = 'keychain' | 'env'

/** 凭据引用（O-13）：只含来源定位与掩码提示，值永不入此结构 */
export interface CredentialRef {
  provider: string
  source: CredentialSource
  /** 来源标识：keychain 服务名 / env 变量名 */
  origin: string
  /** keychain 通道不可用等降级留痕（降级必须显式，禁静默） */
  degraded?: string
}
