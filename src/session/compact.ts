/**
 * 1.14-S2 · 历史压缩面（K-MP-2 / D-40）——策略器 + 执行器 + 确定性摘要
 *
 * 口径（红线先立后码）：
 *  - **append-only 红线**：压缩 = 追加一条 'compact' 事件（payload 携带摘要 + 折叠前缀边界
 *    compactedUpTo），**不改写 / 不删除任何已落链事件**——SessionLog 无 update/delete API，
 *    压缩只走 append；node:test 断言压缩前后 verifyChain() 均 null 且旧事件逐字节不变；
 *  - **投影语义**：compact 只影响其后请求的投影（deriveMessages last-wins），压缩前快照
 *    （atSeq ≤ compact.seq）投影仍为全量形态——N1 不变量（Model-visible means logged）
 *    逐快照自洽，无需豁免；
 *  - **保护段**：首个 system 事件（会话级提示）+ 最近 N turn（protectLastTurns，缺省 4）
 *    不进折叠区间；中途 system 事件按普通事件折叠（内容保留进摘要，信息不丢——D-40 执行期细化）；
 *  - **工具对完整性（toolPairIntegrity）**：折叠边界若落在 toolCall↔toolResult 配对中间
 *    （call 在区间内、result 在保护段）→ 边界回退到该 toolCall（成对整体移出），循环至不动点；
 *  - **fail-visible**：无可压缩区间（全部在保护段 / 已压缩过）→ CAR-E-COMPACT-NORANGE 显式报错，
 *    禁静默成功；摘要生成产物非非空字符串 → CAR-E-COMPACT-SUMMARY 显式报错；
 *  - **零新依赖**：摘要缺省为确定性生成器（轮次意图 + 工具调用统计 + 收口状态——事实拼装，
 *    禁估算）；宿主可注入 LLM 摘要（summarize 缝——内核不依赖 LLM 做压缩）；
 *  - **触发面**：shouldCompact 判定（thresholdEvents 事实计数 + thresholdTokens provider 报告
 *    事实——两维度均禁 tokenizer 估算）+ applyCompaction 立即 API；自动挂载点在宿主装配层
 *    （runTurn 之间调用，内核不改 runTurn 语义）。
 *
 * 1.29（K-2 / K-3，《桌面端连续执行与可读进度-详细设计-2026-12-18》§13）· 回合内压缩两项加法
 * （缺省行为逐字节不变——不传 inTurn / 链上无修剪叙事时与 1.28 同形）：
 *  - **按步保护**（§13.5）：planCompaction / applyCompaction 接受 `{ inTurn: { turnId, protectLastSteps } }`——
 *    保护段不再是「最近 N 回合」而是「活动回合最近 N 步」（缺省 8），正在执行的回合自身可以瘦身。
 *    步边界 = 每次响应在链上的首个事件：chatStep 先落 usage 再落 thinking / assistant，故以 usage
 *    起点为准；usage 缺席（网关不回用量）时以「非响应事件之后的首个 thinking / assistant」兜底；
 *    纯 toolCall 响应不单独计步（并入上一步——少计 = 多保护，保守方向）。活动回合不足 N+1 步
 *    （含首个请求之前）时边界落在活动回合的首个事件，只折叠更早的回合。
 *  - **保留为原文**（设计稿 §13.5-2「用户原话写入摘要开头」的落地形态修正，S94-13 实证）：折叠区间内
 *    ① 本回合的用户原话、② 本回合的常驻注入（上一个 turnEnd 之后的字符串形态 system 事件）、
 *    ③ 尚未派发的排队输入（keptInputs，pendingSteerTurns 同一判别）不进摘要，按原角色重放为活消息。
 *    理由：用户原话写进 system 摘要后，任务不再是 user 消息、投影以 assistant 开头（对把末条 /
 *    首条 assistant 当 prefill 的提供方有语义风险）；常驻注入若随步折叠，模型正在执行的任务会在
 *    回合中途失去宿主为它注入的指令；排队输入被摘要吞掉 = 该消息发出后从未被完整执行
 *    （1.27.7「排队输入不被摘要吞掉」同口径）。
 *  - **摘要输入**剔除保留为原文的事件（不重复进摘要）；摘要首行为内核头 `[回合内压缩摘要] …`
 *    （注入摘要器的产物同样加头——回合内折叠是内核事实，不取决于摘要器）。
 *  - **触发判定**（§13.9）：shouldCompact 跳过 payload.purpose === 'compaction' 的用量——摘要请求的
 *    输入是整段被折叠的历史，计入会在压缩之后立刻再触发。
 *  - **工具结果修剪**（§13.6）：pruneToolResults 追加一条对象形态 system 叙事 payload.type='tool/prune'
 *    （EventKind 零新增——turn/retract 先例；model_visible=0 不出站），指向被修剪的结果 seq；投影在
 *    原位把 result 换成「前 headChars + 标记 + 后 tailChars」（log.ts pruneReplacement 消费），id 等
 *    其余键与配对不变；原始结果完整留在链上，叙事之前的快照仍见原文（N1 由构造保持）。只修剪
 *    超过 minChars 的成功结果（错误结果不动）；已折叠区间内的结果不动（已不出投影）；幂等。
 *    何时修剪由宿主决定（设计：只在触发线越过后）——内核不读窗口、不估 token。
 *
 * 1.30（K-5，《桌面端连续执行与可读进度-详细设计-2026-12-18》§13.13，2026-12-19 用户裁决 N3 立项）· 前序摘要合并
 * ——任一时刻上下文里至多一份摘要。1.29 落地的形态是「各自顺延」：生效的是回合内摘要时，常规摘要 + 历次
 * 回合内摘要逐份留在投影开头（每份封顶 4000 字符，压缩越频繁基线越高）；生效的是常规摘要时前序摘要整份
 * 丢弃（1.14 起行为）。两条路径的摘要输入都只有本次折叠区间。K-5 全部 opt-in：
 *  - **摘要器拿到前序摘要**：applyCompaction 选项 mergePriorSummaries——开启时按与投影同一判据（carriedSummariesOf）
 *    算出当前活着的前序摘要，作为第二个参数交给 summarize(events, prior)。缺省确定性摘要器同形：合并头 +
 *    前序摘要原文在前 + 本次折叠区间的事实摘要在后；合计封顶 MERGED_SUMMARY_MAX_CHARS——超出只截本次事实
 *    部分并注明，**前序不截**（不丢信息优先；前序合计本身已超上限时事实部分为空）。不变量 = 合并后的摘要区
 *    ≤ max(上限, 合并前的摘要区)——合并从不让上下文里的摘要变大（除非上限高于原摘要区）；
 *  - **取代标记**：compact 载荷尾键 supersedes: number[] = 被取代的前序摘要的 seq（开启合并即带该键，无前序
 *    = 空数组）；旧链没有这个键，投影不变。带 supersedes 的链被旧内核读取时所有摘要都显示（内容重复，不出错）；
 *  - **投影取代规则**：收集前序摘要时跳过已被取代的（supersededSummarySeqs——scope 内全部 compact 的 supersedes
 *    并集）。按快照自洽：取代它的那条摘要不在快照范围内时（atSeq 更早），旧摘要照常可见；
 *  - **校验 fail-visible**：supersedes 不是数字数组、指向不存在或非 compact 的 seq、指向自身之后的 compact
 *    （取代未来在逻辑上不成立——设计稿未列，落码补收）→ CAR-E-COMPACT-PAYLOAD；
 *  - **出面**：liveSummaries(log)——当前活着的摘要（带 seq 与模式；宿主据此探测能力，1.29 及之前为 undefined）。
 */
import type { SessionEvent, SessionLog } from './log.ts'
import { pairToolCalls } from './toolPairing.ts'
import { retractedTurnIds } from './retract.ts'
import { pendingSteerTurns } from './steer.ts'

export interface CompactionConfig {
  /** 缺省 false = 行为零变化（1.13 兼容线） */
  enabled?: boolean
  /** 距上次压缩以来的新增事件数阈值（事实计数，非 token 估算）；缺省 200 */
  thresholdEvents?: number
  /**
   * 1.18-K5（D-51）：token 维度阈值——事实源 = 链上最近一条 'usage' 事件（provider 报告，
   * 禁 tokenizer 估算）的 input + cacheRead + cacheCreation 之和（两族归一化后统一口径
   * = 最近一次请求的全上下文：openai prompt_tokens 含 cached 已减法归一、anthropic
   * input_tokens 天然不含 cache——types.ts §1.1）。与 thresholdEvents **任一命中即触发**（OR）。
   * 缺省缺席 = 行为零变化；≤ 0 不生效。补的缺口：真实使用若长期 10~30 轮，事件阈值
   * 永不触及而上下文持续增长到撞 provider 上限（设计 §10.4-2 附带发现）。
   * 子链甄别（实核消解）：K2 子 Agent 子链为独立 SessionLog，其 usage 事件只落子链
   * （汇总走 system kind 防双计）——主链日志内 'usage' 事件必然全部来自主链请求，无污染。
   * 1.29（K-2）：payload.purpose === 'compaction' 的用量（摘要请求）不计入。
   */
  thresholdTokens?: number
  /** 保护最近 N 个 turn 不折叠；缺省 4 */
  protectLastTurns?: number
  /**
   * 1.29（Q-CR11 / CR 设计 §13.3）：触发比例——比例线 = 上下文窗口 × ratio，缺省 0.8（窗口未知时没有比例线）。
   * 内核 shouldCompact 不读它（只认绝对值 thresholdTokens）：窗口真值在宿主装配层，由宿主按比例线折算
   * thresholdTokens；显式 thresholdTokens 压过比例线。取值 0 与 1 之间的小数（CAR-E-CONFIG 校验）。
   */
  thresholdRatio?: number
}

/** 1.29（K-2）：回合内压缩参数——保护活动回合最近 N 步（缺省 8，DSH 缺省同源的保守起步） */
export interface InTurnCompaction {
  /** 活动回合 turnId（其用户原话保留为原文；步计数只看它的响应） */
  turnId: string
  /** 保护最近 N 步原文；缺省 8。超窗恢复（K-4）可缩到 1 */
  protectLastSteps?: number
}

export interface CompactionPlanOpts {
  protectLastTurns?: number
  inTurn?: InTurnCompaction
}

export interface CompactionPlan {
  /** 折叠前缀边界 [0, compactedUpTo)——compact 事件 payload 原样携带 */
  compactedUpTo: number
  /** 折叠区间覆盖的 turn 数（去重） */
  compactedTurns: number
  /** 折叠区间事件引用（供摘要生成；只读） */
  events: readonly SessionEvent[]
  /** 回合内模式专有（缺省压缩无此键——旧调用方的返回形态不变） */
  inTurn?: {
    turnId: string
    protectLastSteps: number
    /** 完整落入折叠区间的本回合步数（边界被工具对完整性回退时，那一步只折叠了响应文本——不计） */
    compactedSteps: number
    /** 落在折叠区间内但保留为原文的排队输入 seq（尚未派发——不进摘要） */
    keptInputs: number[]
    /**
     * 折叠区间内全部保留为原文的事件 seq（升序）：本回合用户原话 / 常驻注入 / 排队输入。宿主为回合内压缩
     * 准备**模型生成**的摘要时，摘要输入 = events 去掉本集合——与 applyCompaction 交给注入摘要器的清单同一份
     */
    keptSeqs: number[]
  }
}

/** 上次压缩边界（无 compact 事件 = 0）——重复压缩不越界（幂等区间的下界） */
function lastCompactedUpTo(log: SessionLog): number {
  let last = 0
  for (const e of log.events) {
    if (e.kind !== 'compact') continue
    const p = (e.payload ?? {}) as { compactedUpTo?: unknown }
    if (typeof p.compactedUpTo === 'number' && p.compactedUpTo > last) last = p.compactedUpTo
  }
  return last
}

/** 1.30（K-5）：活着的前序摘要——seq = compact 事件 seq；mode 缺席 = 常规压缩的摘要 */
export interface LiveSummary {
  seq: number
  mode?: 'in-turn'
  summary: string
}

/** 1.30（K-5）：缺省确定性摘要器合并后的封顶（字符）——只截本次折叠的事实部分，前序摘要不截 */
export const MERGED_SUMMARY_MAX_CHARS = 8000

/**
 * 已被取代的前序摘要 seq（scope 内全部 compact 事件的 supersedes 并集）+ fail-visible 校验：
 * supersedes 不是数字数组 / 指向不存在或非 compact 的 seq / 指向自身之后的 compact → CAR-E-COMPACT-PAYLOAD。
 * 无 compact 带 supersedes 键（1.29 及之前的链）= 空集，旧链投影不变。
 */
export function supersededSummarySeqs(scoped: readonly SessionEvent[]): Set<number> {
  const compactSeqs = new Set<number>()
  for (const e of scoped) if (e.kind === 'compact') compactSeqs.add(e.seq)
  const superseded = new Set<number>()
  for (const e of scoped) {
    if (e.kind !== 'compact') continue
    const declared = (e.payload ?? {}) as { supersedes?: unknown }
    if (declared.supersedes === undefined) continue
    const list = declared.supersedes
    if (!Array.isArray(list) || !list.every((n) => typeof n === 'number' && Number.isInteger(n))) {
      throw new Error(`CAR-E-COMPACT-PAYLOAD: compact 事件 seq=${e.seq} 的 supersedes 不是数字数组（投影拒绝——fail-visible）`)
    }
    for (const seq of list as number[]) {
      if (seq >= e.seq || !compactSeqs.has(seq)) {
        throw new Error(`CAR-E-COMPACT-PAYLOAD: compact 事件 seq=${e.seq} 的 supersedes 指向不存在、非 compact 或不在其前的 seq=${seq}（投影拒绝——fail-visible）`)
      }
      superseded.add(seq)
    }
  }
  return superseded
}

/**
 * 生效摘要 effective 之前还活着的前序摘要（投影出站序）——1.29「前序摘要顺延」的判据单点：自最近一条常规压缩起
 * 依次收集（常规压缩重置、其后的回合内摘要逐条保留）。**不含** effective 自己，也不做取代过滤（调用方按
 * supersededSummarySeqs 减去）；effective 是常规压缩时前序不出站，调用方不进本函数。
 */
export function carriedSummariesOf(scoped: readonly SessionEvent[], effective: SessionEvent): LiveSummary[] {
  const carried: LiveSummary[] = []
  for (const e of scoped) {
    if (e.seq >= effective.seq) break
    if (e.kind !== 'compact') continue
    const pp = (e.payload ?? {}) as { summary?: unknown; mode?: unknown }
    if (typeof pp.summary !== 'string' || !pp.summary.length) {
      throw new Error(`CAR-E-COMPACT-PAYLOAD: compact 事件 seq=${e.seq} 缺有效 summary（前序摘要顺延拒绝——fail-visible）`)
    }
    if (pp.mode === 'in-turn') carried.push({ seq: e.seq, mode: 'in-turn', summary: pp.summary })
    else carried.splice(0, carried.length, { seq: e.seq, summary: pp.summary })
  }
  return carried
}

/** scope（日志前缀）内当前活着的摘要——判别与投影同形：生效摘要 = scope 内最后一条 compact */
function liveSummariesIn(scoped: readonly SessionEvent[]): LiveSummary[] {
  let effective: SessionEvent | undefined
  for (const e of scoped) if (e.kind === 'compact') effective = e
  if (!effective) return []
  const superseded = supersededSummarySeqs(scoped)
  const p = (effective.payload ?? {}) as { summary?: unknown; compactedUpTo?: unknown; mode?: unknown; turnId?: unknown; compactedSteps?: unknown; keptInputs?: unknown }
  if (typeof p.summary !== 'string' || !p.summary.length || typeof p.compactedUpTo !== 'number') {
    throw new Error(`CAR-E-COMPACT-PAYLOAD: compact 事件 seq=${effective.seq} 缺有效 summary/compactedUpTo（liveSummaries 拒绝——fail-visible）`)
  }
  const live: LiveSummary[] = []
  if (p.mode === 'in-turn') {
    if (typeof p.turnId !== 'string' || !p.turnId || typeof p.compactedSteps !== 'number' || !Array.isArray(p.keptInputs) || !p.keptInputs.every((n) => typeof n === 'number')) {
      throw new Error(`CAR-E-COMPACT-PAYLOAD: compact 事件 seq=${effective.seq} 为回合内模式但缺有效 turnId/compactedSteps/keptInputs（liveSummaries 拒绝——fail-visible）`)
    }
    for (const s of carriedSummariesOf(scoped, effective)) if (!superseded.has(s.seq)) live.push(s)
  }
  live.push({ seq: effective.seq, ...(p.mode === 'in-turn' ? { mode: 'in-turn' as const } : {}), summary: p.summary })
  return live
}

/**
 * liveSummaries：当前活着的摘要（带 seq 与模式；投影出站序 = 常规在前、回合内逐条、生效摘要最后）——与
 * deriveMessages 出站的 system 摘要同一判据（carriedSummariesOf + 取代规则）。宿主据此探测内核能力
 * （1.29 及之前为 undefined）、审计页 / doctor 展示；合并时 applyCompaction 交给摘要器的 prior 就是它。
 */
export function liveSummaries(log: SessionLog): LiveSummary[] {
  return liveSummariesIn(log.events)
}

/**
 * shouldCompact：事件阈值 OR token 阈值任一命中（enabled 缺省关 = 零变化）。
 * 事件维度 = 距上次压缩的新增事件数 ≥ thresholdEvents；
 * token 维度（D-51）= 最近一条 usage 事实的全上下文（input+cacheRead+cacheCreation）
 * ≥ thresholdTokens——无 usage（首轮前）不触发；非数值字段容错按 0（stop.ts 聚合同纪律）。
 * 1.29（K-2）：摘要请求的用量（payload.purpose === 'compaction'）跳过——读的是链上最近一条常规用量。
 */
export function shouldCompact(log: SessionLog, cfg: CompactionConfig | undefined): boolean {
  if (!cfg || cfg.enabled !== true) return false
  const threshold = cfg.thresholdEvents ?? 200
  if (log.events.length - lastCompactedUpTo(log) >= threshold) return true
  const thresholdTokens = cfg.thresholdTokens
  if (typeof thresholdTokens === 'number' && thresholdTokens > 0) {
    for (let i = log.events.length - 1; i >= 0; i--) {
      const e = log.events[i]!
      if (e.kind !== 'usage') continue
      const p = (e.payload ?? {}) as { input?: unknown; cacheRead?: unknown; cacheCreation?: unknown; purpose?: unknown }
      if (p.purpose === 'compaction') continue
      const num = (v: unknown) => (typeof v === 'number' ? v : 0)
      return num(p.input) + num(p.cacheRead) + num(p.cacheCreation) >= thresholdTokens
    }
  }
  return false
}

/** 回合内压缩缺省：保护最近 8 步 */
const DEFAULT_PROTECT_LAST_STEPS = 8

/**
 * 活动回合的步起点（seq 升序）——每次响应在链上的首个事件（见文件头「按步保护」）。
 * 摘要请求的用量（purpose='compaction'）不是回合的响应，不作步起点。
 */
function inTurnStepStarts(events: readonly SessionEvent[], turnId: string): number[] {
  const starts: number[] = []
  let prevKind: string | null = null // 本回合上一个事件的 kind
  for (const e of events) {
    if (e.turnId !== turnId) continue
    const p = (e.payload ?? null) as { purpose?: unknown } | null
    const responseSide = e.kind === 'usage' || e.kind === 'thinking' || e.kind === 'assistant'
    if (responseSide && (e.kind === 'usage' || (prevKind !== 'usage' && prevKind !== 'thinking' && prevKind !== 'assistant'))) {
      if (p?.purpose !== 'compaction') starts.push(e.seq)
    }
    prevKind = e.kind
  }
  return starts
}

/**
 * 回合内压缩「保留为原文」的事件 seq 集合——plan（摘要输入剔除）与投影（log.ts deriveMessages）
 * 消费同一函数（禁各写一套）：
 *  ① 本回合（turnId）的 user 事件，seq < compactedUpTo（含早于本次折叠下界的——重复回合内压缩时
 *     前一次保留过的原话这次仍须保留：投影只认最后一条 compact）；
 *  ② 上一个 turnEnd（授权留痕 turnId=authz:… 不算）之后的字符串形态 system 事件，seq < compactedUpTo；
 *  ③ payload.keptInputs（落在折叠区间内的排队输入）。
 */
export function inTurnKeptSeqs(
  events: readonly SessionEvent[],
  inTurn: { turnId: string; compactedUpTo: number; keptInputs: readonly number[] },
): Set<number> {
  const kept = new Set<number>()
  const first = events.find((e) => e.turnId === inTurn.turnId)
  if (!first) {
    for (const seq of inTurn.keptInputs) if (seq < inTurn.compactedUpTo) kept.add(seq)
    return kept
  }
  let keepFrom = 0
  for (const e of events) {
    if (e.seq >= first.seq) break
    if (e.kind === 'turnEnd' && !e.turnId.startsWith('authz:')) keepFrom = e.seq + 1
  }
  for (const e of events) {
    if (e.seq >= inTurn.compactedUpTo) break
    const standing = e.kind === 'system' && typeof e.payload === 'string' && e.seq >= keepFrom
    const ownInput = e.kind === 'user' && e.turnId === inTurn.turnId
    if (standing || ownInput) kept.add(e.seq)
  }
  for (const seq of inTurn.keptInputs) if (seq < inTurn.compactedUpTo) kept.add(seq)
  return kept
}

/**
 * planCompaction：计算折叠区间（纯函数，不落链）。
 * 缺省（数字或 { protectLastTurns }）：保护段 = 首个 system 事件 + 最近 protectLastTurns 个 turn
 * （按 turnId 首次出现序）——1.14 形态不变。
 * 回合内（{ inTurn }）：保护段 = 活动回合最近 protectLastSteps 步（见文件头）。
 * 两种模式共用：lowerBound = max(上次压缩边界, 首个 system.seq + 1)；边界回退保证 toolCall↔toolResult
 * 成对（toolPairIntegrity）；无可压缩区间显式报错。
 */
export function planCompaction(log: SessionLog, opts: number | CompactionPlanOpts = {}): CompactionPlan {
  const protectLastTurns = typeof opts === 'number' ? opts : (opts.protectLastTurns ?? 4)
  const inTurn = typeof opts === 'object' ? opts.inTurn : undefined
  const events = log.events
  const floor = lastCompactedUpTo(log) // 上界不越过上次压缩边界（幂等）

  // 统一规则：折叠区间 = [lowerBound, protectStart)，lowerBound = max(上次压缩边界, 首个 system.seq + 1)
  // ——首个 system（会话级提示）恒不被折叠；floor 已含它时（上次压缩边界在其后）不受限
  const firstSystem = events.find(e => e.kind === 'system')
  const lowerBound = firstSystem ? Math.max(floor, firstSystem.seq + 1) : floor

  let protectStart: number
  let steps: number[] = []
  if (inTurn) {
    const n = Math.max(0, Math.floor(inTurn.protectLastSteps ?? DEFAULT_PROTECT_LAST_STEPS))
    steps = inTurnStepStarts(events, inTurn.turnId)
    if (steps.length > n) protectStart = steps[Math.min(steps.length - 1, Math.max(0, steps.length - n))]!
    else {
      // 不足 N+1 步（含首个请求之前）= 整回合保护：边界 = 活动回合的首个事件——只折叠更早的回合
      const first = events.find(e => e.turnId === inTurn.turnId)
      if (!first) {
        throw new Error(`CAR-E-COMPACT-NORANGE: 回合内压缩找不到活动回合 ${inTurn.turnId} 的事件——禁静默成功`)
      }
      protectStart = first.seq
    }
  } else {
    // 保护起点候选：最近 N 个 turn 的首事件 seq
    const turnFirst = new Map<string, number>()
    for (const e of events) {
      if (e.turnId === 'compaction') continue // 压缩事件自身不构成 turn
      if (!turnFirst.has(e.turnId)) turnFirst.set(e.turnId, e.seq)
    }
    const recentTurns = [...turnFirst.entries()].slice(-protectLastTurns)
    protectStart = recentTurns.length ? Math.min(...recentTurns.map(([, seq]) => seq)) : events.length
  }
  if (protectStart <= lowerBound) {
    const scope = inTurn ? `回合内：活动回合 ${inTurn.turnId} 保护最近 ${inTurn.protectLastSteps ?? DEFAULT_PROTECT_LAST_STEPS} 步` : `首个 system + 最近 ${protectLastTurns} turn`
    throw new Error(`CAR-E-COMPACT-NORANGE: 无可压缩区间（保护段 = ${scope}，上次压缩边界 = ${floor}）——禁静默成功`)
  }

  // toolPairIntegrity：边界落在配对中间 → 回退到 toolCall（成对整体移出），循环至不动点
  // 1.27.4（S-08）：配对按调用代次（session/toolPairing——与投影 / 恢复 / 结算同一规则）：
  // 保护段里的结果只认它所属的那一代调用——同 id 前一代（结果已在折叠区间内）不再误触发回退，
  // 同 id 后一代的调用也不替前一代「认领」结果
  const pairing = pairToolCalls(events)
  for (let guard = 0; guard < 1000; guard++) {
    let earliestCallSeq: number | undefined
    for (const g of pairing.generations) {
      const callSeq = g.call.seq
      if (callSeq < lowerBound || callSeq >= protectStart) continue // 调用不在候选折叠区间
      if (!g.results.some((r) => r.seq >= protectStart)) continue // 该代次的结果不在保护段
      if (earliestCallSeq === undefined || callSeq < earliestCallSeq) earliestCallSeq = callSeq
    }
    if (earliestCallSeq === undefined) break // 无破裂配对——边界成立
    protectStart = earliestCallSeq // 成对整体移出
    if (protectStart <= lowerBound) {
      throw new Error(`CAR-E-COMPACT-NORANGE: 工具对回退后无区间（toolCall↔toolResult 成对完整性不可满足）——禁静默成功`)
    }
  }

  const compacted = events.slice(lowerBound, protectStart)
  const turns = new Set(compacted.map(e => e.turnId))
  if (!inTurn) return { compactedUpTo: protectStart, compactedTurns: turns.size, events: compacted }

  // 回合内：边界（可能被工具对回退）定了之后再算保留为原文的排队输入
  const pending = new Set(pendingSteerTurns(log, { excludeTurnId: inTurn.turnId }).map((q) => q.seq))
  const keptInputs = compacted.filter((e) => e.kind === 'user' && pending.has(e.seq)).map((e) => e.seq)
  const kept = inTurnKeptSeqs(events, { turnId: inTurn.turnId, compactedUpTo: protectStart, keptInputs })
  const keptSeqs = [...kept].sort((a, b) => a - b)
  if (compacted.every((e) => kept.has(e.seq))) {
    throw new Error(`CAR-E-COMPACT-NORANGE: 回合内折叠区间 [${lowerBound}, ${protectStart}) 内只剩保留为原文的事件（用户原话 / 常驻注入 / 排队输入）——禁静默成功`)
  }
  // 完整落入折叠区间的步：起点在区间内且下一步的起点不晚于边界（上次压缩已折叠过的步不重复计；
  // 被工具对回退截断的那一步不计）
  const compactedSteps = steps.filter((s, i) => s >= lowerBound && s < protectStart && (steps[i + 1] ?? Infinity) <= protectStart).length
  return {
    compactedUpTo: protectStart,
    compactedTurns: turns.size,
    events: compacted,
    inTurn: { turnId: inTurn.turnId, protectLastSteps: Math.max(0, Math.floor(inTurn.protectLastSteps ?? DEFAULT_PROTECT_LAST_STEPS)), compactedSteps, keptInputs, keptSeqs },
  }
}

/** 确定性摘要（缺省生成器）：事实拼装（轮次意图 + 工具统计 + 收口状态），禁估算禁 LLM 依赖。
 *  1.27.6（ZS-2）：retracted = 已撤回回合集——其 user 输入不进摘要（摘要一经落链不可改写，撤回也无法
 *  把输入从摘要里摘出；折叠事件数 / seq 区间仍按真实折叠区间报）。
 *  1.29（K-2）：head 提供时替换缺省首行（回合内压缩的内核头行）。
 *  1.30（K-5）：prior = 活着的前序摘要——提供且非空时合并：合并头 + 前序原文在前 + 本次事实在后（mergePrior）。 */
export function defaultSummarizer(events: readonly SessionEvent[], retracted: ReadonlySet<string> = new Set(), head?: string, prior: readonly LiveSummary[] = []): string {
  const cut = (v: unknown, n: number) => {
    const s = typeof v === 'string' ? v : JSON.stringify(v)
    return s.length > n ? s.slice(0, n) + '…' : s
  }
  const lines: string[] = [head ?? `[会话压缩摘要] 折叠事件 ${events.length} 条（${events[0]?.seq ?? 0}–${events.at(-1)?.seq ?? 0}）：`]
  const toolCounts = new Map<string, number>()
  const endReasons = new Map<string, number>()
  for (const e of events) {
    if (e.kind === 'user') {
      if (retracted.size > 0 && retracted.has(e.turnId)) continue // 已撤回输入不进摘要
      lines.push(`- [${e.turnId}] 用户：${cut(e.payload, 200)}`)
    } else if (e.kind === 'assistant' && typeof e.payload === 'string' && e.payload.trim()) lines.push(`- [${e.turnId}] 助手：${cut(e.payload, 160)}`)
    else if (e.kind === 'toolCall') {
      const p = e.payload as { tool?: unknown }
      const name = typeof p?.tool === 'string' ? p.tool : '?'
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
    } else if (e.kind === 'turnEnd') {
      const r = (e.meta as { reason?: unknown } | null)?.reason
      const key = typeof r === 'string' ? r : 'unknown'
      endReasons.set(key, (endReasons.get(key) ?? 0) + 1)
    }
  }
  if (toolCounts.size) {
    lines.push(`工具调用：${[...toolCounts.entries()].map(([t, n]) => `${t} ×${n}`).join('、')}`)
  }
  if (endReasons.size) {
    lines.push(`turn 收口：${[...endReasons.entries()].map(([r, n]) => `${r} ×${n}`).join('、')}`)
  }
  return mergePriorSummaries(lines.join('\n'), prior)
}

/**
 * 1.30（K-5）：缺省确定性摘要器的合并形态——合并头 + 前序摘要原文在前（链序）+ 本次折叠的摘要在后。
 * 封顶只截**本次**部分并注明；前序不截（不丢信息优先）——前序合计已占满上限时本次部分为空、只剩注记。
 */
function mergePriorSummaries(own: string, prior: readonly LiveSummary[]): string {
  if (prior.length === 0) return own
  const lead = `[合并摘要] 以下 ${prior.length} 份为此前留下的摘要（seq ${prior.map((p) => p.seq).join('、')}），原文保留；其后是本次折叠区间的事实概要。\n\n${prior.map((p) => p.summary).join('\n\n')}\n\n`
  if (lead.length + own.length <= MERGED_SUMMARY_MAX_CHARS) return lead + own
  const note = `…[本次折叠区间的事实概要已截断：合并后超出 ${MERGED_SUMMARY_MAX_CHARS} 字符]`
  const budget = MERGED_SUMMARY_MAX_CHARS - lead.length - note.length
  return lead + (budget > 0 ? own.slice(0, budget) : '') + note
}

/**
 * applyCompaction：执行压缩（唯一落链动作 = append 一条 'compact' 事件——原事件链不改写）。
 * summarize 缝：宿主可注入 LLM 摘要（返回非空字符串；缺省确定性生成器）。
 * opts.inTurn：回合内模式（见文件头）——compact 事件多带 mode / turnId / compactedSteps / keptInputs 四个
 * 尾键；事件归属仍为 opts.turnId ?? 'compaction'（不混入回合级扫描）。
 * opts.mergePriorSummaries（1.30 / K-5）：开启时先取当前活着的前序摘要（liveSummaries 同一判据），作为第二个
 * 参数交给 summarize(events, prior)，compact 事件多带尾键 supersedes（被取代的前序摘要 seq）；不开 = 摘要器
 * 只收一个实参、不写该键，与 1.29 逐字节一致。
 */
export function applyCompaction(
  log: SessionLog,
  opts: { protectLastTurns?: number; turnId?: string; summarize?: (events: readonly SessionEvent[], prior: readonly LiveSummary[]) => string; inTurn?: InTurnCompaction; mergePriorSummaries?: boolean } = {},
): SessionEvent {
  const plan = planCompaction(log, { protectLastTurns: opts.protectLastTurns ?? 4, inTurn: opts.inTurn })
  // 1.27.6（ZS-2）：摘要输入剔除已撤回输入（集合取全链——撤回叙事可能落在折叠区间之后）。
  // 注入摘要器拿剔除后的清单；缺省生成器拿全量清单 + 集合（折叠事件数 / seq 区间如实报）。
  const retracted = retractedTurnIds(log.events)
  let base = retracted.size > 0 ? plan.events.filter((e) => !(e.kind === 'user' && retracted.has(e.turnId))) : plan.events
  let head: string | undefined
  if (plan.inTurn) {
    // 回合内：保留为原文的事件不进摘要输入（缺省与注入摘要器同一份清单——用户原话已是活消息，不重复）
    const kept = new Set(plan.inTurn.keptSeqs)
    base = base.filter((e) => !kept.has(e.seq))
    const folded = plan.inTurn.compactedSteps > 0 ? `已折叠本回合前 ${plan.inTurn.compactedSteps} 步` : '本回合的步尚未折叠（只折叠了更早的内容）'
    const live = kept.size ? `；其中 ${kept.size} 条保留为原文——本回合的用户原话、常驻注入与尚未执行的排队消息见其后的消息，不在本摘要内` : ''
    head = `[回合内压缩摘要] 回合 ${plan.inTurn.turnId} ${folded}（折叠事件 ${plan.events.length} 条，seq ${plan.events[0]?.seq ?? 0}–${plan.events.at(-1)?.seq ?? 0}${live}）。以下为被折叠内容的概要：`
  }
  // 1.30（K-5）：开启合并 = 先取当前活着的前序摘要（与投影同一判据），交给摘要器并写 supersedes；不开 = 空数组、不写键
  const merge = opts.mergePriorSummaries === true
  const prior = merge ? liveSummariesIn(log.events) : []
  const body = opts.summarize
    ? merge
      ? opts.summarize(base, prior)
      : (opts.summarize as (events: readonly SessionEvent[]) => string)(base) // 不开合并 = 只传一个实参（1.29 调用形态）
    : defaultSummarizer(base, retracted, head, prior)
  // fail-visible 校验落在摘要器的产物上（加头之前）——回合内头行不得把空摘要撑成非空
  if (typeof body !== 'string' || !body.trim().length) {
    throw new Error(`CAR-E-COMPACT-SUMMARY: 摘要生成产物为空（fail-visible，禁静默折叠空摘要）`)
  }
  const summary = head && opts.summarize ? `${head}\n${body}` : body
  return log.append('runtime', 'compact', opts.turnId ?? 'compaction', {
    summary,
    compactedUpTo: plan.compactedUpTo,
    compactedTurns: plan.compactedTurns,
    compactedEvents: plan.events.length,
    ...(plan.inTurn ? { mode: 'in-turn', turnId: plan.inTurn.turnId, compactedSteps: plan.inTurn.compactedSteps, keptInputs: plan.inTurn.keptInputs } : {}),
    ...(merge ? { supersedes: prior.map((p) => p.seq) } : {}),
  })
}

// ==================== 1.29（K-3）· 工具结果修剪 ====================

/** 修剪叙事判别（payload.type——对象形态 system 叙事，turn/retract 先例） */
export const TOOL_PRUNE_TYPE = 'tool/prune'

export interface ToolPruneTarget {
  /** 被修剪的 toolResult 事件 seq */
  seq: number
  /** 原结果文本长度（字符） */
  chars: number
}

/** 修剪叙事载荷（追加在目标之后；投影据此在原位替换——log.ts） */
export interface ToolPrunePayload {
  type: typeof TOOL_PRUNE_TYPE
  headChars: number
  tailChars: number
  targets: ToolPruneTarget[]
}

/** 可修剪的结果文本：成功结果（无 error 键）的字符串原文，或对象 / 数组结果的 JSON 文本；不可修剪 = null */
function resultTextOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const p = payload as { result?: unknown; error?: unknown }
  if (!('result' in p) || p.error !== undefined) return null
  if (typeof p.result === 'string') return p.result
  try {
    const s = JSON.stringify(p.result)
    return typeof s === 'string' ? s : null
  } catch {
    return null // 不可序列化（BigInt / 循环引用）——不修剪
  }
}

/**
 * pruneToolResults：工具结果修剪的唯一写入点（§13.6）——追加一条 tool/prune 叙事，指向被修剪的结果；
 * 原始结果不改写。候选 = 未折叠区间（seq ≥ 上次压缩边界）内、文本长度 > minChars 的成功结果，且未被
 * 此前的修剪叙事指向过；无候选 = 零追加、返回空数组（幂等）。
 */
export function pruneToolResults(
  log: SessionLog,
  opts: { turnId: string; minChars?: number; headChars?: number; tailChars?: number },
): ToolPruneTarget[] {
  const minChars = opts.minChars ?? 8192
  const headChars = opts.headChars ?? 4096
  const tailChars = opts.tailChars ?? 1024
  const floor = lastCompactedUpTo(log)
  const pruned = new Set<number>()
  for (const e of log.events) {
    if (e.kind !== 'system' || (e.payload as { type?: unknown } | null)?.type !== TOOL_PRUNE_TYPE) continue
    for (const t of (e.payload as ToolPrunePayload).targets ?? []) if (t && typeof t.seq === 'number') pruned.add(t.seq)
  }
  const targets: ToolPruneTarget[] = []
  for (const e of log.events) {
    if (e.seq < floor || e.kind !== 'toolResult' || pruned.has(e.seq)) continue
    const text = resultTextOf(e.payload)
    if (text === null || text.length <= minChars) continue
    targets.push({ seq: e.seq, chars: text.length })
  }
  if (!targets.length) return []
  log.append('runtime', 'system', opts.turnId, { type: TOOL_PRUNE_TYPE, headChars, tailChars, targets } satisfies ToolPrunePayload)
  return targets
}

/**
 * 投影替换（log.ts deriveMessages 消费）：result 换成「前 headChars + 标记 + 后 tailChars」，其余键原样。
 * 文本取自原始事件（链上原文完整——审计与回放可用）；目标不是可修剪的成功结果（异常链形态）时原样出站。
 */
export function pruneReplacement(payload: unknown, spec: { headChars: number; tailChars: number }): unknown {
  const text = resultTextOf(payload)
  if (text === null) return payload
  const marker = `\n…[CAR 已精简：工具结果原长 ${text.length} 字符，中段已省略；需要全文请重新调用工具（缩小范围或分段读取）]…\n`
  return { ...(payload as Record<string, unknown>), result: `${text.slice(0, spec.headChars)}${marker}${text.slice(Math.max(0, text.length - spec.tailChars))}` }
}
