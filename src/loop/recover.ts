/**
 * F13 · 恢复层：interrupted 补记（进程消失后恢复层给未闭合 turn 补状态）
 *
 * 口径（D4 §18 / D5 §19）：
 *  - interrupted = 进程消失后恢复层补记，与 aborted（运行期取消可清理）不可混用
 *  - 未配对 toolCall 补合成错误 toolResult（日志无缺口红线）
 *  - 副作用审计：补记事件带 recovered=true 标记（副作用是否落地由恢复层显式声明为未知）
 */
import type { SessionLog } from '../session/log.ts'
import { pairToolCalls } from '../session/toolPairing.ts'
import { retractedTurnIds } from '../session/retract.ts'
import { appendSettlement } from './settlement.ts'

export interface RecoveryReport {
  /** 补记 interrupted 的 turn 数 */
  turnsClosed: number
  /** 补记合成 toolResult 的未配对调用数 */
  pairedCalls: number
  /**
   * 1.27.4（S-10 / 2026-12-04 交互复核）：恢复前未闭合的用户输入清单（重发为新回合的数据源；
   * 不自动重跑——显式触发面由宿主提供）。旧链（无 turn/dispatch 叙事）dispatched='unknown' 不猜。
   */
  notExecutedTurns: RecoveredTurnInput[]
}

export interface RecoveredTurnInput {
  /** 未闭合回合 turnId */
  turnId: string
  /** 未闭合回合首个 user 事件 seq（重发 retryOf 锚点） */
  seq: number
  /** 未闭合回合的原始用户输入 */
  text: string
  /**
   * 派发分类：'yes' = 链上有本回合的 turn/dispatch 叙事（已派发中断）；'no' = 链上存在任意
   * dispatch 叙事但本回合没有（从未派发——排队引导）；'unknown' = 链上无任何叙事（旧链格式，
   * 无法区分两种形态——不猜）。
   */
  dispatched: 'yes' | 'no' | 'unknown'
}

/** 扫描日志中未闭合的 turn（有 turnStart 语义的用户事件但没有 turnEnd）与未配对 toolCall */
export function recoverInterrupted(log: SessionLog): RecoveryReport {
  const report: RecoveryReport = { turnsClosed: 0, pairedCalls: 0, notExecutedTurns: [] }
  const openTurns = new Set<string>()
  const closedTurns = new Set<string>()
  // 1.27.6（ZS-2）：已撤回回合不是「中断现场」——用户已明确作废该输入：不补记 interrupted、不进
  // notExecutedTurns（否则恢复后又会把它当「未执行输入」请用户重发）。session/retract 单点规则。
  const retracted = retractedTurnIds(log.events)
  for (const e of log.events) {
    if (e.kind === 'user' && !retracted.has(e.turnId)) openTurns.add(e.turnId)
    if (e.kind === 'turnEnd') { closedTurns.add(e.turnId); openTurns.delete(e.turnId) }
  }
  // 1.27.4（S-10）：恢复前的未闭合用户输入清单（先于补记扫描——报告反映恢复前事实）。
  // 派发分类读 turn/dispatch 叙事（宿主调度侧落链——内核恢复层只读不写）。
  const dispatchedTurns = new Set<string>()
  for (const e of log.events) {
    if (e.kind === 'system' && (e.payload as { type?: unknown } | null)?.type === 'turn/dispatch') dispatchedTurns.add(e.turnId)
  }
  if (openTurns.size > 0) {
    const firstUserByTurn = new Map<string, { seq: number; text: string }>()
    for (const e of log.events) {
      if (e.kind !== 'user' || !openTurns.has(e.turnId) || firstUserByTurn.has(e.turnId)) continue
      firstUserByTurn.set(e.turnId, { seq: e.seq, text: typeof e.payload === 'string' ? e.payload : '' })
    }
    for (const [turnId, u] of firstUserByTurn) {
      report.notExecutedTurns.push({
        turnId,
        seq: u.seq,
        text: u.text,
        dispatched: dispatchedTurns.has(turnId) ? 'yes' : dispatchedTurns.size > 0 ? 'no' : 'unknown',
      })
    }
  }
  // 未配对 toolCall → 合成错误 toolResult（副作用状态未知：recovered=true 显式声明）
  // 1.27.4（S-08）：配对按调用代次（session/toolPairing——与投影 / 结算 / 压缩同一规则）：
  //  - 同 id 跨回合重号：前一代的旧结果不再让后一代「看上去已配对」（复核复现——T2 未闭合且
  //    无结果时不补合成补记）；
  //  - 授权通过留痕不是结果：批准后、出结果前崩溃的调用仍补 recovered 结果（此前被当成已配对
  //    跳过——结算随之漏标结果不明）。
  for (const g of pairToolCalls(log.events).generations) {
    if (g.final) continue // 已有终局记录
    if (closedTurns.has(g.call.turnId)) continue // 已闭合 turn 内成对由原逻辑保证
    log.append('runtime', 'toolResult', g.call.turnId, { id: g.id, error: 'recovered: process interrupted before dispatch result', recovered: true })
    report.pairedCalls++
  }
  // 未闭合 turn → 补记 turnEnd=interrupted（不可与 aborted 混用）
  // 1.24-W2（D-W2-2）：补记前先落 settlement——部分链对账 = hasUnknownOutcomes 主战场
  // （上方成对补记的 recovered:true 合成结果在结算里按「结果不明」显式记账，不丢信号）
  for (const turnId of openTurns) {
    appendSettlement(log, turnId, { reason: 'interrupted', recovered: true })
    log.append('runtime', 'turnEnd', turnId, null, { reason: 'interrupted', recovered: true })
    report.turnsClosed++
  }
  return report
}
