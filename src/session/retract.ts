/**
 * 1.27.6 · 排队消息撤回语义（ZS-2 / 2026-12-08《ZCode会话交互借鉴与CAR桌面优化方案》Q-ZS2 用户裁决）
 *
 * 背景（方案 §2.1 纯投影复现）：用户停止回合后，仍留在链上的排队消息——
 *   ① 会进入其后新回合的模型请求（D-47 steerSkip 只隔离「活跃 turn 首事件之后」落链的他 turn
 *      user 事件；排队消息的 seq 已早于新回合起点 → 过滤失效）；② 界面没有任何入口能让它作废。
 *
 * 口径（红线先立后码）：
 *  - **撤回 = 这条指令不执行、且不进后续任何模型请求**（模型不可见）——不是藏起来。append-only
 *    红线下 user 事件本体不可改写 → 以对象形态 system 叙事标记：`turn/retract`（payload.type 先例，
 *    同 turn/dispatch 事件归属被撤回回合；EventKind 零新增；对象形态 system 不投影 = model_visible=0）。
 *  - **单点规则、四处消费**（禁各写一套——S-08 配对器同款纪律）：pendingSteerTurns（FIFO 消费面）/
 *    deriveMessages（模型投影面）/ recoverInterrupted（恢复补记面）/ applyCompaction（摘要输入）。
 *    本模块出「已撤回回合集」这一个判别函数 + 唯一写入函数；消费方只读集合。
 *  - **仅限从未派发的回合**：回合名下只有 user 事件（宿主的 turn/retry 叙事不算派发——重发的排队
 *    回合叙事先于 user 落链）。名下已有 turn/dispatch 叙事或任何模型/工具/收口事件 = 已派发 → 拒绝
 *    （已进入历史的指令无法「从未存在」）；已收口 → 拒绝；重复撤回 → 拒绝。
 *  - **已折入压缩摘要的输入不可撤回**：摘要文本不可改写，撤回也无法把输入从摘要里摘出——拒绝并
 *    fail-visible（不做「看似撤回、实则仍在摘要里」的假撤回）。
 *  - **投影是前缀的纯函数**：撤回叙事在 user 事件之后追加 → 撤回前的请求快照（前缀不含叙事）重算
 *    逐字节不变（N1 逐快照自洽由构造保证）；无 turn/retract 叙事的链四处行为逐字节不变。
 */
import type { SessionEvent, SessionLog } from './log.ts'

/** 撤回叙事 payload.type（对象形态 system——与 turn/dispatch、turn/retry 同族） */
export const TURN_RETRACT_TYPE = 'turn/retract'

export interface TurnRetractPayload {
  type: typeof TURN_RETRACT_TYPE
  /** 被撤回回合 */
  turnId: string
  /** 被撤回回合首个 user 事件 seq（审计锚点——与 turn/retry 的 retryOfSeq 同位语义） */
  seq: number
  /** 用户给出的撤回理由（可选——审计面） */
  reason?: string
}

function isRetractNarrative(e: SessionEvent): boolean {
  return e.kind === 'system' && typeof e.payload === 'object' && e.payload !== null && (e.payload as { type?: unknown }).type === TURN_RETRACT_TYPE
}

/**
 * 已撤回回合集（判别 = kind='system' 且 payload.type='turn/retract'，回合取事件归属 e.turnId——与
 * 恢复层读 turn/dispatch 同口径）。只读派生、不落链；调用方按前缀切片传入（投影前缀纯函数的前提）。
 */
export function retractedTurnIds(events: ReadonlyArray<SessionEvent>): ReadonlySet<string> {
  const out = new Set<string>()
  for (const e of events) {
    if (isRetractNarrative(e)) out.add(e.turnId)
  }
  return out
}

/** 回合是否已派发：名下有 turn/dispatch 叙事，或任何非 user / 非叙事事件（模型 / 工具 / 收口） */
function isDispatched(events: ReadonlyArray<SessionEvent>, turnId: string): boolean {
  for (const e of events) {
    if (e.turnId !== turnId || e.kind === 'user') continue
    if (e.kind === 'system') {
      if ((e.payload as { type?: unknown } | null)?.type === 'turn/dispatch') return true
      continue // 其余叙事（turn/retry 等）不构成派发
    }
    return true
  }
  return false
}

/** 上次压缩折叠边界（无 compact 事件 = 0）——边界之前的输入已进摘要 */
function lastCompactedUpTo(events: ReadonlyArray<SessionEvent>): number {
  let last = 0
  for (const e of events) {
    if (e.kind !== 'compact') continue
    const v = (e.payload as { compactedUpTo?: unknown } | null)?.compactedUpTo
    if (typeof v === 'number' && v > last) last = v
  }
  return last
}

/**
 * 撤回一条从未派发的排队回合（唯一写入点）：校验通过即追加 turn/retract 叙事并返回该事件。
 * 拒绝一律抛错且零落链（fail-visible）：CAR-E-RETRACT-NOTFOUND / -CLOSED / -DISPATCHED / -DUPLICATE /
 * -COMPACTED。运行中的回合名下必有 dispatch 叙事 → 落 -DISPATCHED（想撤回正在执行的回合 = 先停止；
 * 停止不改变其已派发事实，仍不可撤回）。
 */
export function retractQueuedTurn(log: SessionLog, turnId: string, opts: { reason?: string } = {}): SessionEvent {
  const events = log.events
  const userEvents = events.filter((e) => e.kind === 'user' && e.turnId === turnId)
  if (userEvents.length === 0) {
    throw new Error(`CAR-E-RETRACT-NOTFOUND: 回合 ${turnId} 无用户输入——仅排队中的消息可撤回`)
  }
  if (retractedTurnIds(events).has(turnId)) {
    throw new Error(`CAR-E-RETRACT-DUPLICATE: 回合 ${turnId} 已撤回`)
  }
  if (events.some((e) => e.kind === 'turnEnd' && e.turnId === turnId)) {
    throw new Error(`CAR-E-RETRACT-CLOSED: 回合 ${turnId} 已收口——已执行的指令不可撤回`)
  }
  if (isDispatched(events, turnId)) {
    throw new Error(`CAR-E-RETRACT-DISPATCHED: 回合 ${turnId} 已派发执行——仅从未派发的排队消息可撤回（运行中的回合请先停止）`)
  }
  const firstSeq = userEvents[0]!.seq
  const compactedUpTo = lastCompactedUpTo(events)
  if (firstSeq < compactedUpTo) {
    throw new Error(`CAR-E-RETRACT-COMPACTED: 回合 ${turnId} 的输入（seq ${firstSeq}）已折入压缩摘要（边界 ${compactedUpTo}）——摘要不可改写，撤回无法使其不可见`)
  }
  const reason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim().slice(0, 500) : undefined
  return log.append('user', 'system', turnId, {
    type: TURN_RETRACT_TYPE,
    turnId,
    seq: firstSeq,
    ...(reason ? { reason } : {}),
  } satisfies TurnRetractPayload)
}
