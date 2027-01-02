/**
 * append-only 会话日志层（F2 / N1 —— POC-3 断言框架的产品化）
 *
 * 设计口径：
 *  - 哈希链（SHA-256）为 CAR 自研增强（dsh 无此物，源码级核实）——合规卖点落地
 *  - 「Model-visible means logged」：断言口径 = 请求时快照 === 日志前缀 [0, atSeq) 投影
 *  - 1.6-S1（D-23）：投影对同 id toolResult 收敛 last-wins——事件面/审计面不动，模型可见流去冗余
 *  - append-only：本层仅暴露 append/verifyChain/deriveMessages/assertModelVisibleLogged
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { decodeLogBuffer, splitJsonlLines } from './format.ts'
import { pairToolCalls } from './toolPairing.ts'
import { retractedTurnIds } from './retract.ts'
import { carriedSummariesOf, inTurnKeptSeqs, pruneReplacement, supersededSummarySeqs, TOOL_PRUNE_TYPE } from './compact.ts'

export type EventKind = 'user' | 'assistant' | 'toolCall' | 'toolResult' | 'turnEnd' | 'goalUpdate' | 'hostRaw' | 'fork' | 'system' | 'usage' | 'compact' | 'routing' | 'memory' | 'thinking' // M3-S11 加法扩展：多宿主归一化降级通道（pattern 未命中留痕，零静默）；M5-DEC4 加法扩展：跨宿主 fork 标记事件；1.4-S2 加法扩展：system prompt 落链（§3.5.5：新模型可见输入 = 新事件类型）；1.11-S2 加法扩展：usage 计量事实（D-33，actor='runtime'、model_visible=0 不进模型消息流，deriveMessages 不投影）；六值 TurnEndReason 不变；1.14-S2 加法扩展（K-MP-2 / D-40）：历史压缩事件（actor='runtime'，append-only 只追加——payload={summary, compactedUpTo, ...}，投影按 compactedUpTo 前缀折叠为摘要，原事件链不改写）；1.14-S4 加法扩展（K-POOL-1 / D-42）：模型池路由决策（actor='runtime'，payload.type='decide'，selected/reason/retries/attempts——禁静默换模型；model_visible=0 不进模型消息流，deriveMessages 不投影——同 usage 纪律）；1.15-S1 加法扩展（K-MEM-1 / D-46）：白盒记忆操作事件（actor='user' 宿主代理用户操作，turnId='memory' 会话级标识同 'compaction' 先例，payload.type='write'|'edit'|'delete'|'rollback'——审计链同源差异化面，链即版本库〔rollback 恢复数据源=链上 payload.before/after 全文〕；model_visible=0 不进模型消息流——记忆注入走宿主装配层 system ctx 行，deriveMessages 不投影）；1.21 加法扩展（R-TOKENHUB-1 / D-T2）：thinking 事件（actor='model'，payload=thinking 原文禁改写，meta={signature?, redacted?, secretsRedacted?}——先于 assistant/toolCall 落链；投影 = 同 turn 首个 toolCall 消息附加回传（工具环 reasoning_content 契约，Anthropic thinking+tool_use 规范同款）；standalone/隔断/跨 turn 不投影；无 thinking 事件链投影逐字节不变；1.22 加法扩展（1.22 迭代规划 D-B1）：多块语义——一块一事件（多块链每事件 meta.blockIndex=块序，单块链 meta 与 1.21 逐字节同形），投影单块 = 1.21 三元组、多块 = blocks 数组（D-B2，消费方 toAnthropic 双形态展开）；1.24-W2 加法扩展（Q-W2 / D-W2-1）：system kind payload.type='settlement' 回合结算回执（actor='runtime'，一 turn 一张——closeTurn〔turnEnd 之前〕与 recoverInterrupted 补记两产出点，字段见 loop/settlement.ts，CAR_SETTLEMENT=off 可关；model_visible=0 白名单不投影同 usage 纪律））；
export type Actor = 'user' | 'model' | 'plugin' | 'runtime'
export interface SessionEvent {
  seq: number
  ts: number
  actor: Actor
  kind: EventKind
  turnId: string
  payload: unknown
  meta?: Record<string, unknown>
  prevHash: string
  hash: string
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const canonical = (e: Omit<SessionEvent, 'hash'>) =>
  sha(JSON.stringify({ seq: e.seq, ts: e.ts, actor: e.actor, kind: e.kind, turnId: e.turnId, payload: e.payload, meta: e.meta ?? null, prevHash: e.prevHash }))

/**
 * 1.27.5（D-A2d）：执行期记录——工具结果 / 授权决策留痕（AuthzService #commit：turnId=authz:…）/
 * 对象形态 system 审计叙事（bash/*、browser/*、subagent/* 等宿主叙事）。共性：model_visible=0（投影
 * 不出站）且**不开启新的模型响应**——不关闭响应组（兄弟 toolCall 归并的前提）。回合结算回执
 * （payload.type='settlement'）不在其列：它是回合工具阶段的终点，按边界处理。
 * thinking 重放隔断（deriveMessages 主循环）另有口径：仅工具结果与授权留痕透明——对象叙事保留
 * 1.22 隔断语义（S80-4）。
 */
function isAuthzTraceEvent(e: SessionEvent): boolean {
  const p = (e.payload ?? null) as Record<string, unknown> | null
  return e.kind === 'turnEnd' && e.turnId.startsWith('authz:') && typeof p?.authorizationId === 'string'
}
function isExecutionRecord(e: SessionEvent): boolean {
  if (e.kind === 'toolResult' || isAuthzTraceEvent(e)) return true
  const p = (e.payload ?? null) as Record<string, unknown> | null
  return e.kind === 'system' && typeof e.payload !== 'string' && p?.type !== 'settlement'
}

/**
 * 1.27.7（排队输入锚定派发点）：宿主调度叙事 turn/dispatch 判别（对象形态 system——桌面 runTurnAndClose
 * 拾起回合执行时落链；恢复层 / 撤回面读同一叙事，判别口径一致：payload.type + 事件归属 turnId）。
 */
function isDispatchNarrative(e: SessionEvent): boolean {
  return e.kind === 'system' && (e.payload as { type?: unknown } | null)?.type === 'turn/dispatch'
}

/**
 * 1.27.7（排队输入锚定派发点 / 2026-12-12 用户令「新发现的修复」——0.24.0 批 A 验收抓出的既有缺陷）：
 * 把**已派发回合的派发前输入**投影到派发点之后。
 *
 * 缺陷形态：排队输入在发出时刻落链（durability / 恢复面口径——不改），链上位置早于正在执行回合的回答；
 * 按链序出消息时排队回合的首个请求 = [上一问, 本问, 上一答]——自身输入排在上一回合回答之前、末条是
 * assistant（对把末条 assistant 当 prefill 的提供方 = 续写上一回合的回答），装配注入行反倒排在本问之后。
 * D-47 只隔离「更晚排队的输入」，不触及这一序。
 *
 * 规则（入参 = 已过 steerSkip / 撤回过滤的事件，链序；返回值 = 投影主循环的遍历序）：
 *  - **派发前输入** = kind='user' 且 seq 早于本回合首个 turn/dispatch 叙事；派发之后落链的 user 事件
 *    （引导进运行中的回合）不在此列——链序即对话序。
 *  - **锚位** = 派发之后第一个「装配阶段之外」的事件之前——本回合的响应侧事件（usage / assistant /
 *    toolCall / turnEnd…），或窗口期（首个响应落地前）落链的他回合输入；装配阶段事件（kind='system'
 *    注入行与对象叙事、kind='compact'）不设锚。前缀内尚无此类事件（= 首个请求时刻）→ 前缀末尾。装配
 *    注入行（turnId='system'，派发后由 prepare 钩子落链）先于锚位 → 排队回合的请求与「同一条消息串行
 *    发送」逐字节同形（末条 user）；他回合的工具结果 / 授权留痕等不设锚（输入不插进工具对中间）。
 *  - **压缩同口径**：折叠边界按锚位判——作答在保护段的回合，其输入也是活消息（修复前按输入自身 seq
 *    判，排队期间触发压缩的输入在执行时被摘要吞掉）；作答已折叠的回合，输入随作答留在摘要里。
 *  - **前缀的纯函数**：全部判据只读入参（调用方按前缀切片）——N1 逐快照自洽由构造保持。
 *  - **兼容线**：无派发前输入的链（无 turn/dispatch 叙事、或叙事都在 user 事件之前）返回值与 1.27.6 的
 *    过滤结果逐元素同序同引用；链上无叙事时调用方根本不进本函数（deriveMessages）。
 *  - **1.29（K-2）回合内压缩**：kept = 保留为原文的事件 seq（compact.inTurnKeptSeqs 同一集合）——它们虽在
 *    折叠边界之前仍是活消息；活动回合的派发前输入落在折叠区间内时不随作答折叠（作答的后半段仍在保护段），
 *    照常锚定到装配注入之后。kept 缺席 = 1.27.7 表达式原样。
 */
function anchorQueuedInputs(live: readonly SessionEvent[], compactedUpTo: number | undefined, kept?: ReadonlySet<number>): SessionEvent[] {
  const keep = (e: SessionEvent): boolean => (kept?.has(e.seq) ?? false) || compactedUpTo === undefined || e.seq >= compactedUpTo
  const dispatchSeq = new Map<string, number>()
  for (const e of live) {
    if (isDispatchNarrative(e) && !dispatchSeq.has(e.turnId)) dispatchSeq.set(e.turnId, e.seq)
  }
  const isPreDispatchInput = (e: SessionEvent): boolean => e.kind === 'user' && e.seq < (dispatchSeq.get(e.turnId) ?? -1)
  const anchored = new Set<string>()
  for (const e of live) if (isPreDispatchInput(e)) anchored.add(e.turnId)
  if (anchored.size === 0) return live.filter(keep)

  // 锚位：派发之后第一个装配阶段之外的事件（本回合响应侧事件 / 窗口期落链的他回合输入）；未命中 = Infinity
  const assemblyPhase = (e: SessionEvent): boolean => e.kind === 'system' || e.kind === 'compact'
  const anchorPos = new Map<string, number>()
  const awaiting = new Set<string>()
  for (const e of live) {
    if (e.seq === dispatchSeq.get(e.turnId) && anchored.has(e.turnId)) awaiting.add(e.turnId)
    if (awaiting.size === 0) continue
    const responseSide = !assemblyPhase(e)
    for (const t of awaiting) {
      if ((responseSide && e.turnId === t) || (e.kind === 'user' && e.turnId !== t)) {
        anchorPos.set(t, e.seq)
        awaiting.delete(t)
      }
    }
  }
  const before = new Map<number, SessionEvent[]>()
  const tail: SessionEvent[] = []
  const moved = new Set<number>()
  for (const e of live) {
    if (!isPreDispatchInput(e)) continue
    const pos = anchorPos.get(e.turnId) ?? Infinity
    if (pos !== Infinity && compactedUpTo !== undefined && pos < compactedUpTo && !kept?.has(e.seq)) continue // 作答已折叠——输入随作答留在摘要里
    moved.add(e.seq)
    if (pos === Infinity) tail.push(e)
    else (before.get(pos) ?? before.set(pos, []).get(pos)!).push(e)
  }
  const out: SessionEvent[] = []
  for (const e of live) {
    const pre = before.get(e.seq)
    if (pre) out.push(...pre)
    if (moved.has(e.seq) || !keep(e)) continue
    out.push(e)
  }
  out.push(...tail)
  return out
}

export interface ModelSnapshot {
  /** 快照对应日志前缀边界（事件数），断言时逐字节比对前缀投影 */
  atSeq: number
  /**
   * 1.15-S2（K-STEER-1 / D-47）：快照时宿主声明的活跃 turn——提供时快照投影 = 边界内
   * 「活跃 turn 起点之后落链的他 turn user 事件被过滤」口径（与请求投影同构，N1 逐字节
   * 自洽）；缺席 = 全量前缀投影（1.14.1 形态，行为零变化）。
   */
  activeTurnId?: string
  request: unknown[]
}

export class SessionLog {
  readonly sessionId: string
  events: readonly SessionEvent[] = []
  #tail = 'GENESIS'
  #snapshots: ModelSnapshot[] = []
  #sink: ((line: string) => void) | null = null

  constructor(sessionId = 'S-' + Date.now().toString(36)) {
    this.sessionId = sessionId
  }

  /**
   * 挂载落盘 sink（§3.2.M7.5 Step 1-2「先落日志后放行」）：append 时同步写盘，
   * sink 成功后才入内存；sink throw = 写失败 fail-fast（事件不入内存、不推进链尾，
   * 调用方当前 turn 以 error 收口——内存与盘面永不失配）。
   */
  attachSink(sink: (line: string) => void): void {
    this.#sink = sink
  }

  /** 唯一写入路径（append-only；无 update/delete API） */
  append(actor: Actor, kind: EventKind, turnId: string, payload: unknown, meta?: Record<string, unknown>): SessionEvent {
    const e: Omit<SessionEvent, 'hash'> = {
      seq: this.events.length, ts: Date.now(), actor, kind, turnId, payload, meta, prevHash: this.#tail,
    }
    const full: SessionEvent = { ...e, hash: canonical(e) }
    if (this.#sink) this.#sink(JSON.stringify(full))
    this.events = [...this.events, full]
    this.#tail = full.hash
    return full
  }

  /** 模型请求发起时调用（agent-loop 集成点）：登记「请求时快照」；opts.activeTurnId 见 ModelSnapshot 注记 */
  snapshotModelRequest(opts?: { activeTurnId?: string }): ModelSnapshot {
    const filter = opts?.activeTurnId ? { activeTurnId: opts.activeTurnId } : undefined
    const snap: ModelSnapshot = {
      atSeq: this.events.length,
      // 1.15-S2：口径必须随快照落盘——assert 重算时以同口径投影逐字节比对（漏存 = 口径丢失 → N1 假红）
      ...(filter ? { activeTurnId: filter.activeTurnId } : {}),
      request: structuredClone(this.deriveMessages(this.events.length, filter)),
    }
    this.#snapshots.push(snap)
    return snap
  }

  /** 逐链校验；返回 null=完整，否则断链事件序号（审计导出前置，断链即中止） */
  verifyChain(): number | null {
    let prev = 'GENESIS'
    for (const e of this.events) {
      if (e.prevHash !== prev || e.hash !== canonical(e)) return e.seq
      prev = e.hash
    }
    return null
  }

  /**
   * 投影：从日志前缀重建模型可见消息流（不依赖模型运行时状态）。
   * 1.6-S1（D-23）同 id toolResult 收敛 last-wins：写类工具授权决策（runtime/toolResult）
   * 与执行结果（plugin/toolResult）成对落链（M4 既有语义冻结——审计全量留痕不动），
   * 模型可见流只保留最终结果（真实 provider 对重复 tool_call_id/tool_use_id 拒绝或未定义，
   * 1.4 观察项经真实适配器落地升级为缺陷面）。id 缺席不收敛（hostRaw/无 id 载荷形态不变，
   * golden ④ 投影语义兼容）；授权拒绝单条即唯一结果原样保留。适配器侧零改动（消费已收敛上游）。
   * 1.27.4（S-08）收敛口径升级为**调用代次**（session/toolPairing——恢复 / 结算 / 压缩共用同一
   * 配对规则）：结果归入其之前最近的同 id 调用，每代次各留自己的最后一条结果——同 id 跨回合
   * 重号时前一代的结果不再被后一代吞掉；单代次链与 1.6-S1 逐字节一致。
   * 1.14-S2（K-MP-2 / D-40）：compact 事件投影——scoped 内最后一条 compact 生效（last-wins），
   * 其 compactedUpTo 前缀折叠为单条 system 摘要（事件原文不改写，仅投影层折叠）；compact 之前的
   * 请求快照（atSeq ≤ compact.seq）不含 compact 事件 → 投影仍为全量形态（N1 不变量自洽——
   * 「请求时发出 = 日志前缀投影」逐快照成立）；无 compact 事件的日志投影与 1.13 逐字节一致。
   * 1.15-S2（K-STEER-1 / D-47）投影隔离：opts.activeTurnId 提供时，跳过「turn 进行中落链的
   * 他 turn user 事件」（特征 = kind='user' 且 seq > 活跃 turn 首事件 seq 且 turnId ≠ 活跃
   * turnId——引导排队事件的链上形态）——**引导 ≠ 注入当前 turn 上下文**；不采用 turn 开始
   * 快照（快照会误杀 turn 内落的 toolResult——agent loop 依赖实时投影），过滤口径精确匹配
   * 「turn 外增量不进、turn 内增量照进」；无引导事件时过滤零命中，投影与 1.14.1 逐字节一致
   * （兼容线）。缺省（无 opts）= 1.14.1 行为零变化。
   * 1.27.5（D-A2d）：响应组归并——**一次模型响应重放为一条 assistant 消息**（同响应的全部 toolCall
   * 相邻出站、tool_result 全部紧随其后）。起因：executeBatch 逐执行逐落链，并行调用的链上形态
   * 必然交错（tc → [授权决策留痕] → [授权通过中间记录] → tr → tc → …），按链序逐条出站会把一次
   * 响应拆成多条 assistant(toolCall) 消息——tokenhub anthropic 形续轮 400（S90 头注）。执行期记录
   * （isExecutionRecord）不开启新响应：响应组开启期间 toolResult 缓冲，其后紧邻的同 turn toolCall
   * 先于缓冲结果出站；非执行期事件关闭响应组并按序冲刷。前缀投影仍是前缀的纯函数（N1 逐快照自洽）。
   * 1.27.6（ZS-2）：撤回输入不出投影——已撤回回合（session/retract 单点规则）的 user 事件与 steerSkip
   * 同层过滤（不进主循环 = 不触达思考隔断 / 响应组关闭等 user 事件副作用，「从未存在」语义）。撤回叙事在
   * user 事件之后追加：撤回前的请求快照前缀不含叙事，重算逐字节不变；无叙事的链 retracted 为空集，
   * 过滤谓词与 1.27.5 逐字节同形。
   * 1.27.7（排队输入锚定派发点）：回合的**派发前输入**（排队消息——发出时刻落链）投影到派发点之后
   *    （装配注入行之后、首个响应事件之前），排队回合的首个请求与串行发送逐字节同形（末条 user，不再以
   *    assistant 结尾）；规则与兼容线见 anchorQueuedInputs。链上无 turn/dispatch 叙事 → 不进该函数，
   *    投影与 1.27.6 逐字节一致。
   * 1.29（K-2）回合内压缩：生效的 compact 事件带 mode='in-turn' 时——
   *    ① **前序摘要顺延**：最近一条常规压缩的摘要 + 其后各条回合内摘要逐条出站（常规压缩仍只出最后一条）。
   *       不顺延的后果：回合开始前折叠了十几轮历史的那份摘要，会在回合中途被回合内摘要顶掉；
   *    ② **保留为原文**：本回合用户原话 / 常驻注入 / 排队输入（compact.inTurnKeptSeqs 同一集合）作为活消息
   *       进入投影流——位置沿用链序与锚定规则，不另起炉灶；
   *    ③ 载荷缺回合内必需键（turnId / compactedSteps / keptInputs）→ CAR-E-COMPACT-PAYLOAD fail-visible。
   *    mode 缺席 = 1.28 表达式原样（旧链逐字节不变）。
   * 1.29（K-3）工具结果修剪：tool/prune 叙事（对象形态 system，自身不出站）指向的 toolResult 在原位换成
   *    「前 head + 标记 + 后 tail」（compact.pruneReplacement）；叙事晚于目标落链 → 修剪之前的快照前缀不含
   *    叙事，仍见原文（N1 由构造保持）。无修剪叙事的链逐字节不变。
   * 1.30（K-5）前序摘要合并：compact 载荷尾键 supersedes（被取代的前序摘要的 seq）——收集前序摘要时跳过已被
   *    取代的（compact.supersededSummarySeqs：scope 内全部 compact 的 supersedes 并集 + fail-visible 校验）；
   *    「前序摘要顺延」的判据收进 compact.carriedSummariesOf（与 liveSummaries / 合并时的前序计算同一单点）。
   *    按快照自洽：取代它的那条摘要不在快照范围内时（atSeq 更早），旧摘要照常可见。无 supersedes 键的链
   *    （1.29 及之前）逐字节不变。
   */
  deriveMessages(upTo?: number, opts?: { activeTurnId?: string }): Array<{ role: string; [k: string]: unknown }> {
    const scoped = upTo !== undefined ? this.events.slice(0, upTo) : this.events
    let compactEvent: SessionEvent | undefined
    for (const e of scoped) { if (e.kind === 'compact') compactEvent = e } // last-wins
    let compactedUpTo: number | undefined
    // 1.29（K-2）：回合内压缩专有状态——缺省压缩两者保持缺席（下方表达式与 1.28 同形）
    let kept: Set<number> | undefined
    let carriedSummaries: string[] = []
    if (compactEvent) {
      const cp = (compactEvent.payload ?? {}) as { summary?: unknown; compactedUpTo?: unknown; mode?: unknown; turnId?: unknown; compactedSteps?: unknown; keptInputs?: unknown }
      if (typeof cp.summary !== 'string' || !cp.summary.length || typeof cp.compactedUpTo !== 'number') {
        throw new Error(`CAR-E-COMPACT-PAYLOAD: compact 事件 seq=${compactEvent.seq} 缺有效 summary/compactedUpTo（投影拒绝——fail-visible）`)
      }
      compactedUpTo = cp.compactedUpTo // 折叠边界 = payload 声明的前缀边界（非 compact 事件自身 seq）
      // 1.30（K-5）：取代标记——scope 内任一 compact 的 supersedes 坏载荷都拒绝（常规生效时前序虽不出站，坏载荷不静默）；
      // 无 compact 带该键（1.29 及之前的链）= 空集，下方表达式不变
      const superseded = supersededSummarySeqs(scoped)
      if (cp.mode === 'in-turn') {
        if (typeof cp.turnId !== 'string' || !cp.turnId || typeof cp.compactedSteps !== 'number' || !Array.isArray(cp.keptInputs) || !cp.keptInputs.every((n) => typeof n === 'number')) {
          throw new Error(`CAR-E-COMPACT-PAYLOAD: compact 事件 seq=${compactEvent.seq} 为回合内模式但缺有效 turnId/compactedSteps/keptInputs（投影拒绝——fail-visible）`)
        }
        kept = inTurnKeptSeqs(scoped, { turnId: cp.turnId, compactedUpTo, keptInputs: cp.keptInputs as number[] })
        // 前序摘要顺延：自最近一条常规压缩起依次收集（常规压缩重置，其后的回合内摘要逐条保留）；
        // 1.30（K-5）：已被取代的（supersedes）跳过
        for (const s of carriedSummariesOf(scoped, compactEvent)) {
          if (!superseded.has(s.seq)) carriedSummaries.push(s.summary)
        }
      }
    }
    // 1.29（K-3）：修剪叙事索引（seq → 头尾长度）；无叙事 = 空表，下方 toolResult 出站表达式不变
    const prunes = new Map<number, { headChars: number; tailChars: number }>()
    for (const e of scoped) {
      if (e.kind !== 'system' || (e.payload as { type?: unknown } | null)?.type !== TOOL_PRUNE_TYPE) continue
      const pp = (e.payload ?? {}) as { headChars?: unknown; tailChars?: unknown; targets?: unknown }
      if (typeof pp.headChars !== 'number' || typeof pp.tailChars !== 'number' || !Array.isArray(pp.targets)) continue
      for (const t of pp.targets) {
        if (t && typeof t.seq === 'number') prunes.set(t.seq, { headChars: pp.headChars, tailChars: pp.tailChars })
      }
    }
    // 1.15-S2 投影隔离（D-47）：活跃 turn 首事件 seq 之后落链的他 turn user 事件 → 跳过
    let steerSkip: ((e: SessionEvent) => boolean) | undefined
    if (opts?.activeTurnId) {
      let turnStartSeq = -1
      for (const e of scoped) {
        if (e.turnId === opts.activeTurnId) { turnStartSeq = e.seq; break }
      }
      if (turnStartSeq >= 0) {
        steerSkip = (e: SessionEvent) => e.kind === 'user' && e.turnId !== opts.activeTurnId && e.seq > turnStartSeq
      } // 活跃 turn 无链上事件（异常形态）→ 不过滤（fail-safe 退化为 1.14.1 全量投影）
    }
    // 1.27.6（ZS-2）：已撤回回合的 user 事件不出投影（集合按前缀切片派生——前缀纯函数）
    const retracted = retractedTurnIds(scoped)
    const hidden = (e: SessionEvent): boolean =>
      (steerSkip?.(e) ?? false) || (retracted.size > 0 && e.kind === 'user' && retracted.has(e.turnId))
    // 1.27.7：链上有 turn/dispatch 叙事才进锚定（无叙事链 = 下方 1.27.6 原表达式，逐字节不变）
    // 1.29（K-2）：kept 在场时保留为原文的事件也算活区间（kept 缺席 = 1.27.7 表达式原样）
    const inLiveRegion = (e: SessionEvent): boolean =>
      (kept !== undefined && kept.has(e.seq)) || compactedUpTo === undefined || e.seq >= compactedUpTo
    let projected = scoped.some(isDispatchNarrative)
      ? anchorQueuedInputs(scoped.filter(e => !hidden(e)), compactedUpTo, kept)
      : compactedUpTo !== undefined ? scoped.filter(e => inLiveRegion(e) && !hidden(e)) : scoped.filter(e => !hidden(e))
    // I-2（G/I-CONF-1，2027-01-02）：画像注入「同类最新一份覆盖」——严格 opt-in：取代者 = projected 中
    // kind='system' + 字符串 payload + meta.injection='user-profile' + meta.replace===true 的 seq 最大者；
    // 存在则其之前的全部 user-profile 注入（任意形态）不再出站。取代关系只看 upTo 前缀切片——取代事件
    // 落链之前发起的快照其前缀不含它，重算与旧版逐字节一致（N1 自洽）；链不改写（append-only /
    // verifyChain 不变），compact 折叠已在上方完成、摘要照常出站（win 若被折叠则不在 projected，自然不存在）。
    // 无 opt-in 事件的链（persona / repo-wiki / 旧形态 user-profile）不进本分支，逐字节不变。
    let profileWinSeq = -1
    for (const e of projected) {
      if (e.kind === 'system' && typeof e.payload === 'string' && e.meta?.injection === 'user-profile' && e.meta?.replace === true) profileWinSeq = e.seq
    }
    if (profileWinSeq >= 0) projected = projected.filter(e => !(e.seq < profileWinSeq && e.kind === 'system' && e.meta?.injection === 'user-profile'))
    // 1.27.4（S-08）：同 id 配对按**调用代次**（session/toolPairing 单点规则——恢复 / 结算 / 压缩
    // 同一函数）：结果归入其之前最近的同 id 调用，每代次投影自己的最后一条结果——同 id 跨回合
    // 重号不再吞前一代的结果（旧全局 lastSeq 只剩最后一代，前代 toolCall 无结果）。单代次链
    // （含授权中间记录 + 最终结果）投影与 1.6-S1 逐字节一致。纯孤儿结果（同 id 首个调用之前）
    // 维持前缀内 last-wins（下方 lastSeqById 仅此用途）。
    const pairing = pairToolCalls(projected)
    const lastSeqById = new Map<string, number>()
    for (const e of projected) {
      if (e.kind !== 'toolResult') continue
      const id = (e.payload as { id?: unknown } | null)?.id
      if (typeof id === 'string') lastSeqById.set(id, e.seq)
    }
    const out: Array<{ role: string; [k: string]: unknown }> = []
    // 1.29（K-2）：回合内压缩——前序摘要逐条顺延在生效摘要之前（缺省压缩 carriedSummaries 为空）
    for (const s of carriedSummaries) out.push({ role: 'system', content: s })
    if (compactEvent) out.push({ role: 'system', content: ((compactEvent.payload as { summary: string }).summary) })
    // 1.21（R-TOKENHUB-1 / D-T3）→ 1.22（D-B2 多块）：thinking 投影——同 turn 内 thinking 事件
    // （一块一事件）按序聚合为块列表，附加到首个后续 toolCall 消息：单块 = 1.21 三元组形态
    // （text/signature?/redacted?，投影逐字节不变——D-T5 兼容线）；多块 = blocks 数组（顶层
    // text/signature 键缺席，消费方 toAnthropic 双形态展开）。standalone（无后续 toolCall）/
    // 被 user·system 隔断 / 跨 turn 不投影（实证：普通两轮历史不要求回传）；assistant(text)
    // 同 turn 不隔断（链序 thinking→assistant→toolCall）；无 thinking 事件投影逐字节不变
    // （N1 快照自洽）。
    let pendingThinkingTurn: string | null = null
    let pendingBlocks: Array<{ text: string; signature?: string; redacted?: boolean }> = []
    // 1.27.3（D-A2c）：thinking 重放扩展——「首 toolCall 消费即清」→「同 turn 每 toolCall 重放」。
    // v4 系 enforce 契约（实测 2026-11-30）要求每条 assistant(tool_calls) 消息都带 reasoning_content：
    // parallel tool use 一轮响应 = 1 段 thinking + N 个 toolCall 事件，消费即清使兄弟调用投影后
    // 无 thinking → wire 无 reasoning_content → HTTP 400（T1-T5 五 turn 全部「首轮 200 → 续轮 400」
    // 五连挂，1.27.2 单点回传只救首条 13/29）。重放边界 = 163 行既有隔断（跨 turn/user/system）+
    // 新 thinking 事件（非连续 thinking = 新响应轮——一轮响应内多块连续落链，1.22 D-B2 多块聚合
    // 依赖连续性）。消费不清空对 anthropic 形的 wire 形态由 toAnthropic 兄弟去重保持（1.27.3，
    // llm.ts——anthropic 形 1.21.1 过审形态逐字节不变）。
    // 1.27.5（D-A2d）：重放不被授权留痕架空——上述「同 turn 每 toolCall 重放」在真实链上曾被授权决策
    // 留痕隔断（turnId=authz:… ≠ 回合号 → 旧隔断条件清空 pendingBlocks，兄弟调用拿到的是 chatStep
    // 占位而非同轮 thinking）。隔断口径：user / system（任意形态——1.22 隔断语义不变，S80-4）/
    // usage（**响应起点**：chatStep 先落 usage 再落 thinking——纯壳响应不得沿用前一响应的 thinking；
    // 旧口径靠授权留痕「顺手」清空，非受控工具无留痕时会串轮）/ 其余事件跨 turn。工具结果与
    // 授权留痕对重放透明（不参与跨 turn 判定）。
    let lastEventKind: string | null = null
    // 1.27.5（D-A2d）：响应组——开启期间的 toolResult 缓冲至组关闭（兄弟 toolCall 先于结果出站）
    let groupTurn: string | null = null
    const groupResults: Array<{ role: string; [k: string]: unknown }> = []
    const closeGroup = (): void => {
      if (groupTurn === null) return
      out.push(...groupResults)
      groupResults.length = 0
      groupTurn = null
    }
    for (const e of projected) {
      const prevKind = lastEventKind
      lastEventKind = e.kind
      // 1.24-W2（D-W2-1）：settlement 回执不投影（model_visible=0 同 usage 纪律——结算凭据是
      // 审计面事实非模型上下文；system kind 语义位但 payload.type 判别排除，先于 thinking
      // 隔断检查，杜绝任何投影面影响；无 settlement 链投影逐字节不变）
      if (e.kind === 'system' && (e.payload as { type?: unknown } | null)?.type === 'settlement') { closeGroup(); continue }
      const exec = isExecutionRecord(e)
      if (!exec && e.kind !== 'toolCall') closeGroup()
      const thinkingTransparent = e.kind === 'toolResult' || isAuthzTraceEvent(e)
      if (pendingBlocks.length && (e.kind === 'user' || e.kind === 'system' || e.kind === 'usage' || (!thinkingTransparent && e.turnId !== pendingThinkingTurn))) pendingBlocks = []
      if (e.kind === 'thinking') {
        // 1.27.3：非连续 thinking = 新响应轮——上一轮块重置（同轮多块聚合不破：块间无他事件）
        if (prevKind !== 'thinking') pendingBlocks = []
        const p = typeof e.payload === 'string' ? e.payload : ''
        if (p.length || e.meta?.redacted === true) {
          pendingThinkingTurn = e.turnId
          pendingBlocks.push({
            text: p,
            ...(typeof e.meta?.signature === 'string' && e.meta.signature ? { signature: e.meta.signature } : {}),
            ...(e.meta?.redacted === true ? { redacted: true } : {}),
          })
        }
        continue // thinking 不单独成消息（无独立回传语义）
      }
      if (e.kind === 'system') {
        // 1.24.1（F4 / 桌面 B-2 演练 2026-11-15 实锤）：对象形态 system = 宿主审计叙事
        //（browser/*、bash/*、session/* 等 payload.type 载体）——不投影（model_visible=0 与
        // settlement 同纪律）。对象叙事落在 assistant(toolCall) 与 toolResult 之间会破坏
        // tool 消息相邻性——openai 严格网关 400（"insufficient tool messages following"，
        // tokenhub deepseek 槽演练实锤）；anthropic 宽容网关则表现为叙事脏上下文。
        // payload 字符串 = system prompt（1.4-S2）/ persona 注入（T-MP）——设计内模型可见，保持投影。
        // 隔断语义不变（对象 system 仍隔断跨叙事 thinking 附加——上一行口径）。
        if (typeof e.payload !== 'string') continue
        // I-2：opt-in 清空（replace:true + 空载荷）不往 out 里塞空 system 消息（对象叙事不受影响）
        if (e.payload === '' && e.meta?.injection === 'user-profile' && e.meta?.replace === true) continue
        out.push({ role: 'system', content: e.payload })
      }
      else if (e.kind === 'user') out.push({ role: 'user', content: e.payload })
      else if (e.kind === 'assistant') out.push({ role: 'assistant', content: e.payload })
      else if (e.kind === 'toolCall') {
        const msg: { role: string; [k: string]: unknown } = { role: 'assistant', toolCall: e.payload }
        // 1.27.3（D-A2c）：重放不消费——同 turn 每个 toolCall 消息都附加同轮 thinking
        //（v4 系 enforce：每条 assistant(tool_calls) wire 消息都必须带 reasoning_content；
        // 「消费即清」旧口径只救段首、兄弟调用 400——T1-T5 五连挂根因）。单块重放形态
        // 与首条逐字节一致；多块重放 blocks 数组同对象引用（消费方只读）。轮次边界 =
        // 163 行隔断 + 非连续 thinking 重置（新响应轮），同 turn 内 pendingBlocks 存续重放。
        if (pendingBlocks.length === 1) {
          const b = pendingBlocks[0]!
          msg.thinking = {
            text: b.text,
            ...(b.signature ? { signature: b.signature } : {}),
            ...(b.redacted ? { redacted: true } : {}),
          }
        } else if (pendingBlocks.length > 1) {
          msg.thinking = { blocks: pendingBlocks } // 1.22（D-B2）：多块形态（provider 原始多块回复的按序重放）
        }
        // 1.27.3 纯壳场景（无 thinking 可重放）不在投影层兜底——占位注入按模型族在 chatStep
        // 收口（deepseek 系 enforce 网关专用；其他 anthropic 网关——尤其 Claude 官方对无签名
        // thinking 块敏感——保持 1.20 wire 字节不变，D-T5 兼容线不破，S33 golden 原样）。
        // 1.27.5（D-A2d）：响应组开启——同 turn 且其间仅执行期记录 = 兄弟调用（同一次响应），组保持
        // 开启、结果继续缓冲；他 turn 调用先关闭前组
        if (groupTurn !== null && groupTurn !== e.turnId) closeGroup()
        groupTurn = e.turnId
        out.push(msg)
      }
      else if (e.kind === 'toolResult') {
        const id = (e.payload as { id?: unknown } | null)?.id
        if (typeof id === 'string') {
          const owner = pairing.resultOwner.get(e.seq)
          if (owner) {
            if (owner.results.at(-1)!.seq !== e.seq) continue // D-23：本代次内 last-wins——授权中间记录让位最终结果
          } else if (lastSeqById.get(id) !== e.seq) continue // 纯孤儿结果：前缀内 last-wins（1.6-S1 兼容线）
        }
        // 1.27.5（D-A2d）：响应组开启期间缓冲（同响应的兄弟 toolCall 先于全部结果出站）；组外结果原位出站
        // 1.29（K-3）：被修剪叙事指向的结果原位换成裁剪后的内容（无叙事 = 原载荷同引用出站）
        const pruned = prunes.get(e.seq)
        ;(groupTurn !== null ? groupResults : out).push({ role: 'toolResult', content: pruned ? pruneReplacement(e.payload, pruned) : e.payload })
      }
    }
    closeGroup()
    return out
  }

  /** N1 不变量断言（CI 门禁雏形）：全部快照必须与当前日志前缀投影逐字节一致（快照口径含 1.15-S2 activeTurnId 过滤） */
  assertModelVisibleLogged(): { ok: boolean; failedAt?: number } {
    for (const s of this.#snapshots) {
      const filter = s.activeTurnId ? { activeTurnId: s.activeTurnId } : undefined
      if (JSON.stringify(s.request) !== JSON.stringify(this.deriveMessages(s.atSeq, filter))) {
        return { ok: false, failedAt: s.atSeq }
      }
    }
    return { ok: true }
  }

  /** 只读统计（供监控/测试） */
  stats() {
    return { events: this.events.length, snapshots: this.#snapshots.length, tailHash: this.#tail }
  }

  /** 从已校验事件数组重建（恢复 #tail，续跑 append 不断链——跨宿主 fork/resume 装载入口） */
  static fromEvents(sessionId: string, events: readonly SessionEvent[]): SessionLog {
    const log = new SessionLog(sessionId)
    ;(log.events as SessionEvent[]) = [...events]
    const last = events[events.length - 1]
    if (last) log.#tail = last.hash
    return log
  }

  /** 导出取证数据（MVP 基础导出：JSONL 全量 + 审计元数据；F15 完整包为 M2） */
  exportJSONL(): string {
    return this.events.map(e => JSON.stringify(e)).join('\n') + '\n'
  }
}

/** 文件路径 → sessionId 推导：`session-<id>.jsonl[.zstd]` 去前缀后缀；`events.jsonl` 取父目录名（审计定位口径） */
export function deriveSessionId(file: string): string {
  const base = file.replace(/.*[/\\]/, '')
  let id = base.replace(/\.jsonl\.zstd$/, '').replace(/\.jsonl$/, '')
  if (id === 'events') {
    const dir = file.replace(/[\\/][^/\\]*$/, '')
    const name = dir.replace(/.*[/\\]/, '')
    if (name && name !== dir) id = name // 有父目录才取父目录名，否则保留 'events'
  } else if (id.startsWith('session-')) id = id.slice('session-'.length)
  return id
}

/**
 * 从 JSONL 文件装载（审计回放/跨机迁移入口）。格式层语义见 format.ts：
 * 撕裂尾显式报告（丢弃崩溃半行，不静默）；完整行解析失败 CAR-E-FORMAT 拒绝装载；
 * 断链 = brokenAt 返回（由调用方决定中止口径）。zstd 文件按 magic 嗅探直读。
 */
export function loadSessionLog(file: string): {
  log: SessionLog
  brokenAt: number | null
  encoding: 'plain' | 'zstd'
  tornTail: boolean
  tornTailBytes: number
} {
  const { text, encoding } = decodeLogBuffer(readFileSync(file))
  const { lines, tornTail, tornTailBytes } = splitJsonlLines(text)
  const events = lines.map((l, i) => {
    try { return JSON.parse(l) as SessionEvent }
    catch (e) { throw new Error(`CAR-E-FORMAT: ${file} 第 ${i + 1} 行非法 JSON——拒绝装载带病日志（${(e as Error).message}）`) }
  })
  const log = SessionLog.fromEvents(deriveSessionId(file), events)
  return { log, brokenAt: log.verifyChain(), encoding, tornTail, tornTailBytes }
}

export { sha as sha256Hex }
