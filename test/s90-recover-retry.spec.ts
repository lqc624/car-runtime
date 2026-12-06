/**
 * s90 · 1.27.4（S-10 / 2026-12-04 交互复核）：恢复报告 notExecutedTurns + turn/dispatch 派发分类。
 *
 * 口径：
 *  - recoverInterrupted 在补记**前**保留未闭合用户输入清单（turnId/seq/text）——「重发为新回合」
 *    的数据源；不自动重跑（显式触发面在宿主 IPC，桌面 zb26 覆盖 E2E）。
 *  - 派发分类读 turn/dispatch 叙事（宿主调度侧落链、model_visible=0——内核恢复层只读不写；
 *    桌面 runTurnAndClose 每次 runTurn 前落一条）：本回合有叙事 = 'yes'（已派发中断）；
 *    链上有任意叙事而本回合没有 = 'no'（从未派发——排队引导）；链上无任何叙事 = 'unknown'
 *    （旧链格式，无法区分两种形态——不猜，复核原文红线）。
 *  - 补记行为零变化：turnsClosed / pairedCalls / recovered 合成结果语义同 s89 / s6。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLog } from '../src/session/log.ts'
import { recoverInterrupted } from '../src/loop/recover.ts'

/** 宿主调度叙事镜像（桌面 runTurnAndClose 形态——内核测试内复刻，分类只读 payload.type） */
const dispatch = (log: SessionLog, turnId: string): void => log.append('runtime', 'system', turnId, { type: 'turn/dispatch', turnId })

test('s90 恢复报告：notExecutedTurns 保留未闭合输入——已派发 yes / 从未派发 no；补记前扫描', () => {
  const log = new SessionLog('s90')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1') // 已派发（宿主拾起执行）
  log.append('model', 'toolCall', 'T1', { id: 'c1', tool: 'probe', args: {} }) // 中断现场：调用无结果
  log.append('user', 'user', 'T2', '问二') // 排队引导——从未派发
  const report = recoverInterrupted(log)
  assert.deepEqual(report.notExecutedTurns, [
    { turnId: 'T1', seq: 0, text: '问一', dispatched: 'yes' },
    { turnId: 'T2', seq: 3, text: '问二', dispatched: 'no' },
  ], '清单 = 恢复前事实（seq = 首个 user 事件——重发 retryOf 锚点）')
  assert.equal(report.turnsClosed, 2, '补记行为不变')
  // 补记不触碰输入原文（重发数据源完整性）
  assert.deepEqual(log.events.filter((e) => e.kind === 'user').map((e) => e.payload), ['问一', '问二'])
})

test('s90 旧链 unknown：链上无任何 turn/dispatch 叙事 → dispatched=unknown（不猜）', () => {
  const log = new SessionLog('s90-old')
  log.append('user', 'user', 'T1', '旧链输入') // 1.27.4 前格式：无调度叙事
  log.append('model', 'assistant', 'T1', '半截回答')
  const report = recoverInterrupted(log)
  assert.deepEqual(report.notExecutedTurns, [{ turnId: 'T1', seq: 0, text: '旧链输入', dispatched: 'unknown' }])
  assert.equal(report.turnsClosed, 1)
})

test('s90 干净链：无未闭合回合 = notExecutedTurns 空数组（报告形态稳定）', () => {
  const log = new SessionLog('s90-clean')
  log.append('user', 'user', 'T1', '一')
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  const report = recoverInterrupted(log)
  assert.deepEqual([report.turnsClosed, report.pairedCalls, report.notExecutedTurns], [0, 0, []])
})

test('s90 叙事不是 user 事件：只有回合首条 user 进清单；系统叙事不构成回合', () => {
  const log = new SessionLog('s90-narrative-only')
  log.append('runtime', 'system', 'session', { type: 'session/policy', policy: 'default' }) // 会话级叙事（turnId='session'）
  dispatch(log, 'T1') // 有叙事但回合 user 已闭合
  log.append('user', 'user', 'T1', '已收口的一问')
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  const report = recoverInterrupted(log)
  assert.deepEqual([report.turnsClosed, report.notExecutedTurns], [0, []], '闭合回合不入清单；叙事 turnId 不冒充回合')
})
