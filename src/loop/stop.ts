/**
 * F5 · 最小 turn 级停止语义（ADR-001 实装）
 *
 * 口径（《系统设计》F5 / D4-D5 机制对照 / POC-3 I4）：
 *  - step 三结果：completed / max-tokens / null（null = 工具结果交回模型，非异常）
 *  - TurnEndReason 六值：completed / max-tokens / aborted / error / blocked / interrupted
 *    （aborted=运行期取消可清理；interrupted=进程消失后恢复层补记——不可混用，S1/S2 仅实装前者）
 *  - ADR-001：max-tokens 解析前收口（截断响应不解析工具调用，禁补全半截 JSON）；
 *    只读白名单可选补错重试（preset.maxTokens.retryReadOnly）；endReasonTrail 保守判定：
 *    turn 内任一 step 撞限 → turn/end 保留 max-tokens，不被后续成功 step 冲销
 *  - 工具收口：concludesTurn=OR（任一 true 即收口）；terminate=AND（整批 finalized 全 true 才中断）
 *  - 取消：未派发调用补记成对事件（toolCall + 合成错误 toolResult），日志无缺口
 *  - 1.11-S2（D-33 / 计量设计 §3.3）：turnEnd meta.usage = 本 turn usage 事件四分量求和
 *    （聚合在内核消费侧单点 closeTurn——适配器无状态 ACL；无 usage 事件 → meta 不带 usage 键，
 *    缺省=未采集向后兼容；撞限/异常 turn 照常聚合，截断前已完成请求的 usage 事实不吞）
 */
import type { SessionLog } from '../session/log.ts'
import { CarM8Error } from '../runtime-core/errors.ts'
import { redactSecrets } from '../security/secrets.ts'
import { appendSettlement } from './settlement.ts'

export type StepOutcome = 'completed' | 'max-tokens' | 'null'
export type TurnEndReason = 'completed' | 'max-tokens' | 'aborted' | 'error' | 'blocked' | 'interrupted'
export type SideEffect = 'readonly' | 'write'

export interface ToolCall { id: string; tool: string; args: Record<string, unknown> }

/**
 * 1.30.1（G9 参数签名）：工具调用的参数签名——键序无关的规范化 JSON + 空白折叠。同一组参数换个键序 /
 * 多个空格仍是同一组；参数值变了（换路径、换命令）= 不同签名。G9 熔断预检据此判「同一次失败的重试」。
 */
function argsSignature(args: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
        : v
  try {
    return JSON.stringify(canon(args) ?? null).replace(/\s+/g, ' ')
  } catch {
    return String(args)
  }
}

/**
 * M-10（安全复核 2026-11-29 P1）· toolCall 落链前 args 脱敏（K-FS-4 同红线：链上不得进密钥原文）：
 * args 逐 string 叶子过 redactSecrets（模型面/链面同源——投影进后续模型历史即脱敏形态）；
 * 命中数 > 0 时 meta.secretsInArgs 计数（thinking 块 secretsRedacted 同口径——审计可数不静默）。
 * 零命中 = payload/meta 逐字节不变（既有链面与 golden 全兼容）；授权卡面为内存态原文，
 * 与链面脱敏形态分立（用户确认仍见原文——确认保真优先）。
 */
export function redactToolCallForChain(call: ToolCall): { payload: ToolCall; secretsInArgs: number } {
  let redacted = 0
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const r = redactSecrets(v)
      redacted += r.redacted
      return r.text
    }
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val)
      return out
    }
    return v
  }
  const args = (walk(call.args) ?? {}) as Record<string, unknown>
  return { payload: { ...call, args }, secretsInArgs: redacted }
}

function appendToolCallForChain(log: SessionLog, actor: 'model' | 'runtime', turnId: string, call: ToolCall): void {
  const r = redactToolCallForChain(call)
  log.append(actor, 'toolCall', turnId, r.payload, r.secretsInArgs > 0 ? { secretsInArgs: r.secretsInArgs } : undefined)
}
export interface ToolDef {
  declaredSideEffect: SideEffect
  concludesTurn?: boolean
  terminate?: boolean
  run(args: Record<string, unknown>): Promise<unknown>
  // —— 1.4-S1 声明面加法（进模型 ToolDefinition；执行面与声明面同一对象——声明面=授权面红线）——
  description?: string
  parameters?: unknown
}
/** 模型单步响应（provider 形态；stopReason 为不可变透传——ADR-001） */
export interface ModelStep {
  text?: string
  stopReason: 'stop' | 'length' | 'toolUse' | 'error'
  /** 仅 stopReason=toolUse 时有意义；length 时 provider 可能给半截信息（CAR 不解析其 args） */
  toolCalls?: ToolCall[]
  /** length 时 provider 给出的「截断工具调用」：只有名字，args 不可信 */
  truncatedTools?: Array<{ id: string; tool: string }>
}

export interface TurnPreset {
  /** ADR-001：只读白名单补错重试开关（默认关） */
  maxTokensRetryReadOnly?: boolean
  /** 权限模式（F4 集成点）：confirm 下写操作需审批回调放行 */
  mode?: 'readonly' | 'confirm' | 'full'
  /** 确认模式审批回调：返回 true 放行 */
  authorize?: (call: ToolCall) => Promise<boolean>
  /**
   * 1.13.0（K-FS-1）：authorizeAll=true 将 confirm 模式的授权门扩展到 readonly 类工具
   * （文件安全规则轴的读取面——读取的询问/拒绝规则可达）；缺省 false = 既有行为零变化
   * （readonly 模式契约不变：写类一律拒、只读类照常放行；full 整体旁路）。
   */
  authorizeAll?: boolean
  maxSteps?: number
  /** F13：OR/AND 收口可配置（默认 any/all = M1 行为等价） */
  aggregate?: { concludesTurn?: 'any' | 'all'; terminate?: 'any' | 'all' }
  /** F13：授权拒绝即收口 blocked（默认 false = 模型继续调整）；1.17-K4（V2-a）缺省随档位收敛——readonly 恒 true（显式传参可覆盖） */
  blockOnDeny?: boolean
  /**
   * 1.17-K4（D-50 / G8）：拒绝累计熔断——同 turn denies 累计 ≥ N 即收口 blocked（gate:'denyBreaker'）。
   * 缺省 3（预防性闸门：真实样本从未超过 1 次/turn——设计 §10.4-3 诚实定位）；0 = 关。
   */
  denyBreaker?: number
  /**
   * 1.17-K4（D-50 / G9）：重复失败熔断——失败签名（tool + 归一化错误串）同 turn 连续 ≥ N 后，
   * 下一次**同工具同参数**不再派发（成对补记 no-dispatch 事件）并收口 blocked（gate:'repeatFailureBreaker'）。
   * 异签名放行（允许探索，禁撞墙）；成功派发重置连击。缺省 2；0 = 关。
   * 1.30.1：预检还须同参数（argsSignature）——参数变了 = 换了做法，放行。
   */
  repeatFailureBreaker?: number
}

export interface TurnResult { reason: TurnEndReason; steps: number; endReasonTrail: Array<{ seq: number; reason: TurnEndReason }> }

/**
 * 1.23-W1（D-W1-6）：取消时机标注（W-0 审计 F-W0-3——aborted 三路径链上不区分）——
 * 'before-request' = 请求未发出（runTurn 循环头 / chatStep 零 chunk 流结束检查）；
 * 'in-flight' = 在途打断（chatStep chunk 间隙 / 有 chunk 后的流结束检查）。
 * 缺省缺席 = 1.22 形态（terminate 型 abort 为工具主动收口语义，非取消，不带键）。
 */
export class TurnAborted extends Error {
  constructor(readonly abortedAt?: 'before-request' | 'in-flight') { super('CAR-ABORTED: turn cancelled by user') }
}

/**
 * 1.11-S2（D-33 / 计量设计 §3.3）：turn 级 usage 聚合——扫描本 turn 的 'usage' 事件（事实本体
 * 在 JSONL，聚合由事实行求和而非运行时状态；字段非数值容错跳过不吞计数）。无 usage 事件
 * 返回 undefined → turnEnd meta 不带 usage 键（缺省=未采集，旧格式向后兼容）。
 */
function turnUsageFrom(log: SessionLog, turnId: string): { input: number; output: number; cacheRead: number; cacheCreation: number; requests: number; segments?: { reasoningTokens: number } } | undefined {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheCreation = 0
  let requests = 0
  let reasoning: number | undefined
  for (const e of log.events) {
    if (e.kind !== 'usage' || e.turnId !== turnId) continue
    const p = (e.payload ?? {}) as Record<string, unknown>
    if (typeof p.input === 'number') input += p.input
    if (typeof p.output === 'number') output += p.output
    if (typeof p.cacheRead === 'number') cacheRead += p.cacheRead
    if (typeof p.cacheCreation === 'number') cacheCreation += p.cacheCreation
    // 1.14-S3（K-MP-2b / D-41）：分段聚合——任一请求携带 segments.reasoningTokens 即求和；
    // 全 turn 无分段事实 = meta.usage 不带 segments 键（禁估算补造）
    const seg = (p.segments ?? null) as { reasoningTokens?: unknown } | null
    if (seg && typeof seg.reasoningTokens === 'number') reasoning = (reasoning ?? 0) + seg.reasoningTokens
    requests++
  }
  if (!requests) return undefined
  return { input, output, cacheRead, cacheCreation, requests, ...(reasoning !== undefined ? { segments: { reasoningTokens: reasoning } } : {}) }
}

export async function runTurn(opts: {
  log: SessionLog
  turnId: string
  model: () => Promise<ModelStep>
  tools: Map<string, ToolDef>
  preset?: TurnPreset
  signal?: { aborted: boolean }
  /**
   * 1.27.4（S-05 / 2026-12-04 交互复核）：回合装配钩子（宿主装配层 preflight）。每回合至多
   * 执行一次，位置 = 首个请求快照之前——钩子内落链的装配事件（召回 / 常驻指令对账 / 压缩）
   * 进入首个请求投影（N1 逐快照自洽）。用于「user 事件已在链上」的回合（引导排队：发出
   * 时刻落链，轮到执行才装配——装配事件不得提前写入，否则污染当前 turn 请求）。
   * 抛错 = 正常 error 收口（本函数 catch：turnEnd reason:'error' + stage:'prepare' +
   * settlement——宿主禁私补 turnEnd）；循环头已取消的回合不装配（零请求零注入）。
   * 缺省缺席 = 既有行为逐字节不变。
   */
  prepare?: () => void | Promise<void>
  /**
   * 1.29（K-1 / S94，《桌面端连续执行与可读进度-详细设计-2026-12-18》§13.4·§13.7）：步前检查钩子——
   * **每一步**的请求快照之前执行（装配钩子之后；ctx.step = 即将执行的步序，从 1 起）。钩子内落链的事件
   * 进入该步请求（N1 逐快照自洽）——上下文压力检查必须排在这里：模型回调收到请求时再落压缩事件，
   * 实际发出的请求就与此前留下的快照不一致。超窗重试（recover）重跑同一步时钩子再执行一次。
   * 抛错**不收口回合**（回合进行中的压缩失败只告警——与回合开始前的装配钩子相反）：吞掉并置位，
   * turnEnd 带尾键 beforeStepFailed:true（仅钩子失败过的回合出现；既有形态零新键）。两个例外按取消
   * 语义走：钩子抛 TurnAborted → aborted 收口；异步钩子执行期间 signal 翻转 → 不再发出请求，
   * 循环头按 aborted（before-request）收口。循环头已取消的回合不执行钩子。
   * 同步返回的钩子不让出（首个请求与不传钩子时同拍——宿主既有时序不变）；返回 Promise 才等待。
   * 缺省缺席 = 既有行为逐字节不变。
   */
  beforeStep?: (ctx: { step: number }) => void | Promise<void>
  /**
   * 1.29（K-4 / S94，§13.8）：超窗恢复回调。某一步的模型请求以 CarM8Error 且 kind='context-limit-suspect'
   * （疑似上下文超限）失败时，内核先调用本回调再决定是否收口：返回 true = 上下文确实缩小了 →
   * **重试同一步**（步数计数不变，beforeStep 再执行一次），turnEnd 带尾键 contextRetry:1；返回非 true
   * 或自身抛错 → 按现状以 error 收口（kind 不变，不被回调错误顶替）。每回合至多重试 1 次；非超窗错误
   * 不触发。不重放副作用：失败发生在模型请求阶段，这一步还没有派发任何工具调用。
   * 缺省缺席 = 超窗仍以 error 收口（钉在旧内核上的降级形态）。
   */
  recover?: (err: unknown) => boolean | void | Promise<boolean | void>
}): Promise<TurnResult> {
  const { log, turnId, model, tools, preset = {}, signal } = opts
  const maxSteps = preset.maxSteps ?? 32
  const trail: Array<{ seq: number; reason: TurnEndReason }> = []
  let sawMaxTokens = false
  let steps = 0

  // 1.11-S2（D-33）：turnEnd 落链单点包装——聚合本 turn usage 事件（无 usage 不带键，
  // 缺省=未采集向后兼容）；reason 保持 meta 首键，usage 恒为加法尾键
  // 1.24-W2（D-W2-2）：turnEnd 之前先落 settlement 结算回执（turnEnd 保持终止标记语义；
  // hints 仅 terminate 收口传递 stopRequested——不落 turnEnd meta，D-W2-4）
  // 1.29（K-1 / K-4）：beforeStepFailed / contextRetry 为条件尾键（仅对应事件发生过的回合出现，
  // 位置在 usage 之后——既有键序不变）
  let beforeStepFailed = false
  let recoverUsed = false // K-4：重试名额（每回合 1 个，调用恢复回调时即占用）
  let contextRetry = 0 // K-4：确实重试过（恢复回调返回 true）才落 turnEnd 尾键
  const closeTurn = (meta: Record<string, unknown>, hints?: { stopRequested?: boolean }) => {
    const usage = turnUsageFrom(log, turnId)
    // 1.18.2-K8（R-K7-2）：计量缺失 fail-visible——商汤网关实测 20% 概率 message_delta
    // 不带 usage（流正常回复但计量整条缺席）→ 缺失口径纪律不落半条事实（turnUsageFrom
    // undefined），缺失本身在此显式标注：本 turn 存在 assistant 事件（模型有可见输出 ⇒
    // 必有请求）而无 usage 聚合时带 usageMissing: true（加法尾键，与 usage 同语义位）
    const hasAssistant = log.events.some((e) => e.kind === 'assistant' && e.turnId === turnId)
    appendSettlement(log, turnId, meta, hints)
    return log.append('runtime', 'turnEnd', turnId, null, {
      ...meta,
      ...(usage ? { usage } : hasAssistant ? { usageMissing: true } : {}),
      ...(beforeStepFailed ? { beforeStepFailed: true } : {}),
      ...(contextRetry ? { contextRetry } : {}),
    })
  }

  // 1.17-K4（D-50 / V2-a）：blockOnDeny 缺省随档位收敛——readonly 恒 true（拒绝即收口，禁在
  // 错误理解模式的路上烧 token；「看一眼再决定」应切 confirm——三档设计本义）；confirm/full
  // 缺省 false 不变；显式传参可覆盖任何档位
  const blockOnDeny = preset.blockOnDeny ?? preset.mode === 'readonly'
  // 1.17-K4（D-50）：G8/G9 熔断阈值（缺省 3/2；0 = 关——A/B 与回退通道）
  const denyBreaker = preset.denyBreaker ?? 3
  const repeatFailureBreaker = preset.repeatFailureBreaker ?? 2
  let totalDenies = 0
  // G9 失败签名连击（turn 级）：成功派发重置；授权拒绝不重置（拒绝 ≠ 探索进展）
  let lastSignature: string | null = null
  let lastFailureTool: string | null = null
  /** 1.30.1：最近一次失败的参数签名（熔断预检的同参数判据——见 argsSignature） */
  let lastFailureArgs: string | null = null
  let signatureStreak = 0
  /** 失败签名 = tool + 归一化错误串（去空白/时间戳/长 hex id、截断 200——确定性好比对） */
  const failureSignature = (tool: string, err: string) =>
    (tool + ':' + err.replace(/\s+/g, ' ').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<ts>').replace(/\b[0-9a-f]{8,}\b/g, '<id>')).slice(0, 200)
  const advanceStreak = (tool: string, err: string, args: unknown) => {
    const sig = failureSignature(tool, err)
    if (sig === lastSignature) signatureStreak++
    else { lastSignature = sig; signatureStreak = 1 }
    lastFailureTool = tool
    lastFailureArgs = argsSignature(args)
  }

  const executeBatch = async (calls: ToolCall[]): Promise<{ concludesTurn: boolean; concludesAll: boolean; terminateVotes: number; terminateAll: boolean; finalized: number; denies: number; breakerTripped: string | null }> => {
    let concludesTurn = false
    let concludesVotes = 0
    let terminateVotes = 0
    let finalized = 0
    let denies = 0
    let breakerTripped: string | null = null
    for (const call of calls) {
      if (signal?.aborted) {
        // 取消：未派发调用补记成对事件（日志无缺口）
        appendToolCallForChain(log, 'runtime', turnId, call)
        log.append('runtime', 'toolResult', turnId, { id: call.id, error: 'aborted-before-dispatch' })
        continue
      }
      const def = tools.get(call.tool)
      appendToolCallForChain(log, 'model', turnId, call)
      // G9（D-50）熔断预检：同签名连击已达阈值且本次同工具 → 不再派发（错误串须派发方知，
      // 预检口径 = 同工具紧邻重试——换工具探索不受影响；换参数异错误的甄别发生在 streak < 阈值期）。
      // 未派发也成对落链（与取消补记同纪律——日志无缺口），breakerTripped 交主循环收口。
      // 1.30.1（桌面长任务实战缺口五）：预检还须**同参数**——此前只认工具名：子 Agent 同路径连败 2 次后
      // 改对路径的那次重试被拦（子链回合 blocked，整段调研报废）。参数变了 = 放行；它若以同签名再败，
      // 连击照常推进（新参数这一组再败到阈值同样被拦）。
      // 位置在 def 查找前：unknown tool 连击（def 缺失分支 continue）同样要被拦
      if (repeatFailureBreaker > 0 && signatureStreak >= repeatFailureBreaker && lastFailureTool === call.tool && argsSignature(call.args) === lastFailureArgs) {
        log.append('runtime', 'toolResult', turnId, {
          id: call.id,
          error: 'repeated-identical-failure: breaker tripped (no dispatch)',
          signature: lastSignature,
        })
        breakerTripped = lastSignature
        continue
      }
      if (!def) {
        log.append('plugin', 'toolResult', turnId, { id: call.id, error: `unknown tool "${call.tool}"` })
        // G9：unknown tool 同为失败面（模型反复叫错工具名 = 撞墙形态之一）
        advanceStreak(call.tool, `unknown tool "${call.tool}"`, call.args)
        continue
      }
      // 权限门（F4 集成点）：write 类在 readonly/confirm 模式需放行；1.13.0（K-FS-1）：
      // authorizeAll=true 且 confirm 时 readonly 类同门（规则轴读取面），readonly 模式契约不变
      const gated = preset.mode !== 'full' &&
        (def.declaredSideEffect === 'write' || (preset.authorizeAll === true && preset.mode === 'confirm'))
      if (gated) {
        const granted = preset.mode === 'confirm' ? await (preset.authorize?.(call) ?? Promise.resolve(false)) : false
        // 1.27.4（S-01 / 2026-12-04 交互复核）：授权等待跨越停止边界的二次取消检查——authorize
        // 返回（含已批准）后、决策留痕与派发前 signal 可能已翻转；此时批准不派发（否则副作用
        // 与用户停止意图相反——复核复现 abort-then-approve 落盘实锤）。补成对 aborted-before-dispatch
        // 结果（toolCall 已在链，日志无缺口）；denies 不计（取消 ≠ 拒绝——blockOnDeny/G8 不得把
        // 停止记成 blocked），回合交主循环 aborted 收口。已派发在途副作用不在此承诺（settlement 如实呈现）。
        if (signal?.aborted) {
          log.append('runtime', 'toolResult', turnId, { id: call.id, error: 'aborted-before-dispatch' })
          continue
        }
        log.append('runtime', 'toolResult', turnId, { id: call.id, error: 'authorization-denied', granted, mode: preset.mode })
        if (!granted) { denies++; continue }
      }
      // 工具错误 = 成对 toolResult 交回模型（US-5/D5 语义：工具错误是结果而非 turn 中断——
      // 与取消补记成对事件同纪律；turn 级 error 仅保留给模型请求/协议层失败）
      let result: unknown
      let toolError: string | undefined
      try {
        result = await def.run(call.args)
      } catch (e) {
        result = undefined
        toolError = String(e)
      }
      log.append('plugin', 'toolResult', turnId, { id: call.id, result, ...(toolError ? { error: toolError } : {}) })
      // G9 连击推进：同签名 streak++，异签名重开（允许探索——换参数后不同错误 = 不同签名）；
      // 成功派发重置（拒绝不重置——拒绝 ≠ 探索进展）
      if (toolError) advanceStreak(call.tool, toolError, call.args)
      else { lastSignature = null; lastFailureTool = null; lastFailureArgs = null; signatureStreak = 0 }
      finalized++
      if (def.concludesTurn) { concludesTurn = true; concludesVotes++ }
      if (def.terminate) terminateVotes++
    }
    return {
      concludesTurn, concludesAll: finalized > 0 && concludesVotes === finalized,
      terminateVotes, terminateAll: finalized > 0 && terminateVotes === finalized,
      finalized, denies, breakerTripped,
    }
  }

  // 1.27.4（S-05）：装配钩子执行一次标记 + 抛错标记（turnEnd meta 带 stage:'prepare'——审计可分
  // 「装配失败」与「模型请求失败」；仅钩子抛错时置位，既有 error 形态零新键）
  let prepared = false
  let prepareFailed = false
  try {
    while (steps < maxSteps) {
      if (signal?.aborted) {
        // 1.23-W1（D-W1-6）：循环头取消 = 请求未发出（无在途请求）
        const seq = closeTurn({ reason: 'aborted', abortedAt: 'before-request' }).seq
        trail.push({ seq, reason: 'aborted' })
        return { reason: 'aborted', steps, endReasonTrail: trail }
      }
      // 1.27.4（S-05）：回合装配钩子——取消检查之后、首个请求快照之前，每回合一次。
      // 装配期间（异步钩子）的取消由既有循环内取消语义收口（chatStep 零 chunk 检查）
      if (!prepared) {
        prepared = true
        if (opts.prepare) {
          try {
            await opts.prepare()
          } catch (e) {
            prepareFailed = true
            throw e
          }
        }
      }
      steps++
      // 1.29（K-1）：步前检查钩子——请求快照之前，每步一次。抛错不收口回合（置位 → turnEnd 尾键）；
      // TurnAborted = 取消语义照常上抛；异步钩子期间被取消 → 不发请求，循环头收口
      if (opts.beforeStep) {
        // 同步钩子不让出（await void 也会让出一个微任务）——首个请求与不传钩子时同拍，宿主既有时序
        // （发送的同一拍请求已在途）不因挂了步前检查而改变；返回 Promise 才等待
        let pending: void | Promise<void>
        try {
          pending = opts.beforeStep({ step: steps })
          if (pending) await pending
        } catch (e) {
          if (e instanceof TurnAborted) throw e
          beforeStepFailed = true
        }
        if (signal?.aborted) {
          steps--
          continue
        }
      }
      // 1.15-S2（K-STEER-1 / D-47）：快照带活跃 turn 口径——与请求投影（chatStep 内
      // activeTurnId 过滤）同构，N1 逐快照自洽；无引导事件时与 1.14.1 逐字节一致
      log.snapshotModelRequest({ activeTurnId: turnId }) // agent-loop 集成点：请求时快照（N1）
      let step: ModelStep
      try {
        step = await model()
      } catch (e) {
        // 1.29（K-4）：疑似超窗 → 先交恢复回调；返回 true = 上下文确实缩小 → 重试同一步（步数不变）。
        // 名额在调用回调时即占用（回调抛错 / 返回非 true / 重试后仍超窗都按现状 error 收口），
        // 原错误原样上抛——不被回调错误顶替，kind 保持 context-limit-suspect
        if (opts.recover && !recoverUsed && e instanceof CarM8Error && e.kind === 'context-limit-suspect') {
          recoverUsed = true
          let recovered = false
          try {
            recovered = (await opts.recover(e)) === true
          } catch {
            recovered = false
          }
          if (recovered) {
            contextRetry = 1
            steps--
            continue
          }
        }
        throw e
      }

      if (step.stopReason === 'error') {
        const seq = closeTurn({ reason: 'error' }).seq
        trail.push({ seq, reason: 'error' })
        return { reason: 'error', steps, endReasonTrail: trail }
      }

      // ===== ADR-001：解析前收口 =====
      if (step.stopReason === 'length') {
        sawMaxTokens = true
        const readonlyRetry = preset.maxTokensRetryReadOnly === true
        const trunc = step.truncatedTools ?? []
        const retryable = readonlyRetry && trunc.every(t => tools.get(t.tool)?.declaredSideEffect === 'readonly')
        if (retryable && trunc.length) {
          // Pi 式补错重试：只读白名单工具收到「参数可能被截断」错误结果，交回模型下轮
          for (const t of trunc) {
            log.append('runtime', 'toolCall', turnId, { id: t.id, tool: t.tool, args: {}, truncated: true })
            log.append('runtime', 'toolResult', turnId, { id: t.id, error: 'arguments may be truncated (max-tokens)' })
          }
          continue
        }
        // 默认收口：截断响应不解析、不执行任何工具调用
        const seq = closeTurn({ reason: 'max-tokens' }).seq
        trail.push({ seq, reason: 'max-tokens' })
        return { reason: 'max-tokens', steps, endReasonTrail: trail }
      }

      if (step.stopReason === 'toolUse' && step.toolCalls?.length) {
        const batch = await executeBatch(step.toolCalls)
        totalDenies += batch.denies
        // F13：授权拒绝即收口（blockOnDeny 产出点——blocked 仅新增产出点，枚举不增）；
        // 1.17-K4（V2-a）：blockOnDeny 缺省随档位（readonly 恒 true）——G6 单次拒绝即收口，
        // 开则 G8 无机会触发（设计 §5.4 共存口径）
        if (blockOnDeny && batch.denies > 0) {
          const seq = closeTurn({ reason: 'blocked', denies: batch.denies }).seq
          trail.push({ seq, reason: 'blocked' })
          return { reason: 'blocked', steps, endReasonTrail: trail }
        }
        // G8（D-50）：拒绝累计熔断——同 turn denies 累计 ≥ 阈值收口 blocked（止损优先于
        // conclude/terminate 判定；denies 为 turn 级累计跨 batch）
        if (denyBreaker > 0 && totalDenies >= denyBreaker) {
          const seq = closeTurn({ reason: 'blocked', denies: totalDenies, gate: 'denyBreaker' }).seq
          trail.push({ seq, reason: 'blocked' })
          return { reason: 'blocked', steps, endReasonTrail: trail }
        }
        // G9（D-50）：重复失败熔断——executeBatch 已补记 no-dispatch 成对事件，此处收口
        if (batch.breakerTripped) {
          const seq = closeTurn({ reason: 'blocked', gate: 'repeatFailureBreaker', signature: batch.breakerTripped }).seq
          trail.push({ seq, reason: 'blocked' })
          return { reason: 'blocked', steps, endReasonTrail: trail }
        }
        const agg = preset.aggregate ?? {}
        const abortedNow = (agg.terminate ?? 'all') === 'any' ? batch.terminateVotes > 0 : batch.terminateAll
        if (abortedNow) { // terminate 收口：默认 AND（整批），可配置 any
          // 1.24-W2：工具主动 stop 语义 → settlement stopRequested=true（hints 不落 meta，D-W2-4）
          const seq = closeTurn({ reason: 'aborted' }, { stopRequested: true }).seq
          trail.push({ seq, reason: 'aborted' })
          return { reason: 'aborted', steps, endReasonTrail: trail }
        }
        const concludedNow = (agg.concludesTurn ?? 'any') === 'any' ? batch.concludesTurn : batch.concludesAll && batch.finalized > 0
        if (concludedNow) { // concludesTurn 收口：默认 OR，可配置 all
          const reason: TurnEndReason = sawMaxTokens ? 'max-tokens' : 'completed'
          const seq = closeTurn({ reason }).seq
          trail.push({ seq, reason })
          return { reason, steps, endReasonTrail: trail }
        }
        // null：工具结果交回模型，继续下一 step（非异常）
        continue
      }

      // stopReason === 'stop'：模型自然完成
      const reason: TurnEndReason = sawMaxTokens ? 'max-tokens' : 'completed'
      const seq = closeTurn({ reason }).seq
      trail.push({ seq, reason })
      return { reason, steps, endReasonTrail: trail }
    }
    const seq = closeTurn({ reason: 'error', detail: 'max-steps' }).seq
    trail.push({ seq, reason: 'error' })
    return { reason: 'error', steps, endReasonTrail: trail }
  } catch (e) {
    if (e instanceof TurnAborted) {
      // 1.23-W1（D-W1-6）：chatStep 甄别过的取消时机随异常携带（terminate 型 abort 不经此路径）
      const seq = closeTurn({ reason: 'aborted', ...(e.abortedAt ? { abortedAt: e.abortedAt } : {}) }).seq
      trail.push({ seq, reason: 'aborted' })
      return { reason: 'aborted', steps, endReasonTrail: trail }
    }
    // 1.4-S4：CarM8Error 保形——code/userHint/retryable 进 turnEnd（A080001 引导文案「请运行
    // car doctor」可达用户；非 CarM8Error 维持 String(e) 口径不变）；
    // 1.23-W1（D-W1-3）：+kind 失败细类（加法尾键——B080001 多形态分型，审计 F-W0-2）
    const m8 = e instanceof CarM8Error
    const detail = m8 ? `${e.slug}: ${e.message}` : String(e)
    const seq = closeTurn({
      reason: 'error', detail,
      ...(m8 ? { code: e.code, userHint: e.userHint, retryable: e.retryable, ...(e.kind ? { kind: e.kind } : {}) } : {}),
      // 1.27.4（S-05）：装配钩子抛错 = 正常 error 收口且可审计分型（加法尾键——仅该形态出现）
      ...(prepareFailed ? { stage: 'prepare' } : {}),
    }).seq
    trail.push({ seq, reason: 'error' })
    return { reason: 'error', steps, endReasonTrail: trail }
  }
}
