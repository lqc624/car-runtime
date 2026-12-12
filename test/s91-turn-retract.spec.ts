/**
 * s91 · 1.27.6（ZS-2 / 2026-12-08 ZCode 会话交互借鉴篇 Q-ZS2 用户裁决）：排队消息撤回语义。
 *
 * 背景（方案 §2.1 纯投影复现）：停止回合后仍留在链上的排队消息 T2——
 *   ① 泄漏进下一条新消息 T3 的请求（D-47 steerSkip 只隔离「活跃 turn 首事件之后」落链的他 turn user；
 *      T2 的 seq 已早于 T3 起点 → 过滤失效）；
 *   ② 且界面没有任何入口能让一条排队消息作废。
 * 「撤回」= 这条指令**不执行且不进后续任何模型请求**（模型不可见）——不是藏起来。append-only 红线下
 * user 事件本体不可改写，故以对象形态 system 叙事 `turn/retract`（payload.type 先例，EventKind 零新增，
 * model_visible=0）标记，内核四个消费点同步跳过：
 *   - pendingSteerTurns（FIFO 消费面）    - deriveMessages（模型投影面）
 *   - recoverInterrupted（恢复补记面）    - 压缩摘要输入（applyCompaction）
 *
 * 口径：
 *  - **撤回仅限从未派发的回合**：回合名下只有 user 事件。名下已有任何其它事件（turn/dispatch 叙事 /
 *    assistant / toolCall / toolResult / usage / thinking…）= 已派发 → CAR-E-RETRACT-DISPATCHED
 *    （已进入历史的指令无法「从未存在」）；已收口 → CAR-E-RETRACT-CLOSED。
 *  - **已折入压缩摘要的输入不可撤回**：摘要文本不可改写，撤回也无法把文本从摘要里摘出 →
 *    CAR-E-RETRACT-COMPACTED（fail-visible 拒绝，不做「看似撤回实则仍在摘要里」的假撤回）。
 *  - 投影是前缀的纯函数：撤回叙事在 user 事件之后追加 → 撤回前的请求快照（前缀不含叙事）重算逐字节
 *    不变（N1 逐快照自洽由构造保证）；无 turn/retract 叙事的链四个消费点行为逐字节不变。
 *
 * s91a~d 只用既有符号 + 手写契约形态叙事（落码前必红——红证）；s91e 起消费新出面 retractQueuedTurn。
 *
 * 登记事实（现状钉成可执行证据，非设计意图）：s91b′ 未撤回的排队输入会进入其后新回合（宿主 FIFO
 * 收口 + 撤回面的动机）。
 * s91h 原为第二条登记事实——排队回合首个请求的消息序 = 自身输入先于上一回合回答、末条为 assistant
 * （0.24.0 批 A 验收反转探针抓出，普通排队即成立）；已由 1.27.7「排队输入锚定派发点」修复面翻红改写为
 * 对话序断言（2026-12-12 用户令「新发现的修复」）——规则与完整矩阵见 s92。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLog } from '../src/session/log.ts'
import { pendingSteerTurns } from '../src/session/steer.ts'
import { recoverInterrupted } from '../src/loop/recover.ts'
import { applyCompaction } from '../src/session/compact.ts'

/** 新出面按需装载：s91a~d 只依赖既有符号——落码前运行时它们因**行为**而红（红证），不因模块缺席整体失败 */
async function mod(): Promise<typeof import('../src/session/retract.ts')> {
  return import('../src/session/retract.ts')
}

/** 契约形态叙事（内核测试内手写——与 retractQueuedTurn 产出同形；s91e 对拍） */
const retractNarrative = (log: SessionLog, turnId: string, seq: number): void => {
  log.append('user', 'system', turnId, { type: 'turn/retract', turnId, seq })
}
const close = (log: SessionLog, turnId: string, reason = 'completed'): void => {
  log.append('runtime', 'turnEnd', turnId, null, { reason })
}
const dispatch = (log: SessionLog, turnId: string): void => {
  log.append('runtime', 'system', turnId, { type: 'turn/dispatch', turnId })
}
/** 完整回合：user → dispatch → assistant → turnEnd */
const turn = (log: SessionLog, turnId: string, text: string): void => {
  log.append('user', 'user', turnId, text)
  dispatch(log, turnId)
  log.append('model', 'assistant', turnId, `答:${text}`)
  close(log, turnId)
}
const userTexts = (msgs: Array<{ role: string; content: unknown }>): unknown[] =>
  msgs.filter((m) => m.role === 'user').map((m) => m.content)

// ────────────── 红证段（落码前必红：旧内核不认识 turn/retract） ──────────────

test('s91a pendingSteerTurns：撤回的排队回合不再枚举（FIFO 消费面）；未撤回的照常', () => {
  const log = new SessionLog('s91a')
  turn(log, 'T1', '一')
  log.append('user', 'user', 'T2', '排队B')
  log.append('user', 'user', 'T3', '排队C')
  retractNarrative(log, 'T2', 4)
  assert.deepEqual(pendingSteerTurns(log).map((p) => p.turnId), ['T3'], '撤回的 T2 出队，T3 保序')
})

test('s91b deriveMessages：撤回输入零残留——新回合与全量投影均不可见（模型投影面）', () => {
  const log = new SessionLog('s91b')
  log.append('user', 'user', 'T1', '任务A')
  dispatch(log, 'T1')
  log.append('model', 'assistant', 'T1', '开始处理A')
  log.append('user', 'user', 'T2', '排队B')
  close(log, 'T1', 'aborted') // 用户停止
  retractNarrative(log, 'T2', 3)
  log.append('user', 'user', 'T3', '新指令C')
  dispatch(log, 'T3')
  assert.deepEqual(userTexts(log.deriveMessages(log.events.length, { activeTurnId: 'T3' })), ['任务A', '新指令C'], 'T3 请求不含「排队B」')
  assert.deepEqual(userTexts(log.deriveMessages()), ['任务A', '新指令C'], '全量投影同样零残留')
})

test('s91b′ 未撤回的排队输入仍会进入其后新回合——复现事实登记（宿主 FIFO 收口 + 撤回面的动机）', () => {
  const log = new SessionLog('s91b-fact')
  log.append('user', 'user', 'T1', '任务A')
  dispatch(log, 'T1')
  log.append('model', 'assistant', 'T1', '开始处理A')
  log.append('user', 'user', 'T2', '排队B')
  close(log, 'T1', 'aborted')
  log.append('user', 'user', 'T3', '新指令C') // 旧宿主形态：新回合越过未闭合的 T2 先跑
  dispatch(log, 'T3')
  assert.deepEqual(userTexts(log.deriveMessages(log.events.length, { activeTurnId: 'T3' })), ['任务A', '排队B', '新指令C'], 'D-47 只隔离活跃 turn 之后的他 turn user——T2 在 T3 起点之前')
})

test('s91c recoverInterrupted：撤回回合不补记 interrupted、不进 notExecutedTurns（恢复补记面）', () => {
  const log = new SessionLog('s91c')
  log.append('user', 'user', 'T1', '一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '排队B')
  retractNarrative(log, 'T2', 2)
  const report = recoverInterrupted(log)
  assert.equal(report.turnsClosed, 1, '只补记已派发中断的 T1')
  assert.deepEqual(report.notExecutedTurns.map((t) => t.turnId), ['T1'], '撤回的 T2 不是「未执行输入」——用户已明确作废')
  assert.equal(log.events.some((e) => e.kind === 'turnEnd' && e.turnId === 'T2'), false, '撤回回合永不闭合（无 turnEnd 伪造）')
  assert.deepEqual(pendingSteerTurns(log), [], '恢复后队列空')
})

test('s91d applyCompaction：摘要输入剔除撤回输入（确定性摘要与注入摘要器同口径）；原事件链不改写', () => {
  const log = new SessionLog('s91d')
  log.append('runtime', 'system', 'session', { type: 'session-start' })
  turn(log, 'T1', '第一问')
  log.append('user', 'user', 'T2', '撤回的机密指令')
  retractNarrative(log, 'T2', 5)
  turn(log, 'T3', '第三问')
  turn(log, 'T4', '第四问')
  turn(log, 'T5', '第五问')
  const before = log.events.map((e) => e.hash)
  const compact = applyCompaction(log, { protectLastTurns: 2 }) // 折叠 [T1, T2, T3]，保护 T4 / T5
  const summary = (compact.payload as { summary: string; compactedEvents: number })
  assert.equal(summary.summary.includes('撤回的机密指令'), false, '摘要不得携带已撤回输入')
  assert.ok(summary.summary.includes('第一问') && summary.summary.includes('第三问'), '未撤回输入照常进摘要')
  assert.deepEqual(log.events.slice(0, before.length).map((e) => e.hash), before, '原事件逐字节不改写（append-only）')
  assert.equal(log.verifyChain(), null)
})

// ────────────── retractQueuedTurn 出面（落码后生效） ──────────────

test('s91e retractQueuedTurn：成功形态——叙事归属该回合、锚定首个 user seq；retractedTurnIds 派生', async () => {
  const { retractQueuedTurn, retractedTurnIds } = await mod()
  const log = new SessionLog('s91e')
  turn(log, 'T1', '一')
  log.append('user', 'user', 'T2', '排队B')
  const ev = retractQueuedTurn(log, 'T2')
  assert.equal(ev.kind, 'system')
  assert.equal(ev.turnId, 'T2', '事件归属被撤回回合（与 turn/dispatch 同口径）')
  assert.deepEqual(ev.payload, { type: 'turn/retract', turnId: 'T2', seq: 4 })
  assert.equal(ev.actor, 'user', '用户决策（宿主代理用户操作——同白盒记忆事件口径）')
  assert.deepEqual([...retractedTurnIds(log.events)], ['T2'])
  assert.deepEqual(pendingSteerTurns(log), [])
})

test('s91e retractQueuedTurn：校验矩阵——不存在 / 已收口 / 已派发 / 重复 / 已折入摘要 = fail-visible 零落链', async () => {
  const { retractQueuedTurn } = await mod()
  const notFound = new SessionLog('s91e-nf')
  turn(notFound, 'T1', '一')
  const n0 = notFound.events.length
  assert.throws(() => retractQueuedTurn(notFound, 'T9'), /CAR-E-RETRACT-NOTFOUND/)
  assert.equal(notFound.events.length, n0, '拒绝 = 零落链')

  const closed = new SessionLog('s91e-closed')
  turn(closed, 'T1', '一')
  assert.throws(() => retractQueuedTurn(closed, 'T1'), /CAR-E-RETRACT-CLOSED/)

  // 已派发未收口（崩溃现场：有 dispatch 叙事 / 模型事件，无 turnEnd）——不可撤回
  const dispatched = new SessionLog('s91e-dispatched')
  dispatched.append('user', 'user', 'T1', '一')
  dispatch(dispatched, 'T1')
  assert.throws(() => retractQueuedTurn(dispatched, 'T1'), /CAR-E-RETRACT-DISPATCHED/)
  const noNarrative = new SessionLog('s91e-dispatched-legacy')
  noNarrative.append('user', 'user', 'T1', '一')
  noNarrative.append('model', 'assistant', 'T1', '半截') // 旧链无 dispatch 叙事——按「名下有非 user 事件」判已派发
  assert.throws(() => retractQueuedTurn(noNarrative, 'T1'), /CAR-E-RETRACT-DISPATCHED/)

  const dup = new SessionLog('s91e-dup')
  turn(dup, 'T1', '一')
  dup.append('user', 'user', 'T2', '二')
  retractQueuedTurn(dup, 'T2')
  const n1 = dup.events.length
  assert.throws(() => retractQueuedTurn(dup, 'T2'), /CAR-E-RETRACT-DUPLICATE/)
  assert.equal(dup.events.length, n1)

  // 已折入压缩摘要：T2 的 user seq 早于 compactedUpTo
  const folded = new SessionLog('s91e-folded')
  folded.append('runtime', 'system', 'session', { type: 'session-start' })
  folded.append('user', 'user', 'T1', '一')
  folded.append('user', 'user', 'T2', '二')
  folded.append('user', 'user', 'T3', '三')
  folded.append('user', 'user', 'T4', '四')
  applyCompaction(folded, { protectLastTurns: 1 }) // 折叠含 T2 的前缀
  const n2 = folded.events.length
  assert.throws(() => retractQueuedTurn(folded, 'T2'), /CAR-E-RETRACT-COMPACTED/)
  assert.equal(folded.events.length, n2)
})

test('s91f N1 自洽：撤回前的请求快照重算逐字节不变；撤回后的请求零残留；旧链（无叙事）投影不变', async () => {
  const { retractQueuedTurn } = await mod()
  const log = new SessionLog('s91f')
  log.append('user', 'user', 'T1', '任务A')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '排队B') // T1 执行中排队
  const snapBefore = log.snapshotModelRequest({ activeTurnId: 'T1' }) // 撤回前的请求（T2 被 D-47 隔离）
  assert.deepEqual(userTexts(snapBefore.request), ['任务A'])
  close(log, 'T1', 'aborted')
  retractQueuedTurn(log, 'T2')
  log.append('user', 'user', 'T3', '新指令C')
  dispatch(log, 'T3')
  const snapAfter = log.snapshotModelRequest({ activeTurnId: 'T3' })
  assert.deepEqual(userTexts(snapAfter.request), ['任务A', '新指令C'])
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true }, '全部快照与当前投影逐字节一致')
})

test('s91g 同回合多条 user 事件：撤回按回合整体生效；未撤回回合行为逐字节不变（兼容线）', async () => {
  const { retractQueuedTurn } = await mod()
  const log = new SessionLog('s91g')
  log.append('user', 'user', 'T2', '排队甲')
  log.append('user', 'user', 'T2', '排队乙')
  log.append('user', 'user', 'T3', '排队丙')
  const legacy = JSON.stringify(log.deriveMessages()) // 无叙事：三条全量投影（1.27.5 形态）
  assert.equal(userTexts(log.deriveMessages()).length, 3)
  retractQueuedTurn(log, 'T2')
  assert.deepEqual(userTexts(log.deriveMessages()), ['排队丙'], 'T2 两条整体出投影')
  assert.equal(JSON.stringify(SessionLog.fromEvents('s91g-legacy', log.events.slice(0, 3)).deriveMessages()), legacy, '无叙事前缀投影不变')
})

test('s91h 排队回合首个请求 = 对话序（1.27.7 修复面改写：原登记事实「自身输入先于上一回合回答、末条 assistant」已修——规则与矩阵见 s92）', () => {
  // 缺陷形态：排队输入在发出时刻落链（durability / 恢复面口径），链上位置早于正在执行回合的回答；投影
  // 按链序出消息——排队回合的首个请求曾是 [上一问, 本问, 上一答]。D-47 只隔离「更晚排队的输入」，不改写
  // 这一序。0.24.0 批 A 验收反转探针抓出（普通排队即成立）→ 1.27.7：派发前输入投影到派发点之后。
  const shape = (msgs: Array<{ role: string; content: unknown }>): unknown[] => msgs.map((m) => [m.role, m.content])
  const log = new SessionLog('s91h')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '问二') // T1 执行中排队 ×2（发出时刻落链）
  log.append('user', 'user', 'T3', '问三')
  log.append('model', 'assistant', 'T1', '答一')
  close(log, 'T1')
  dispatch(log, 'T2')
  const t2First = log.deriveMessages(undefined, { activeTurnId: 'T2' })
  assert.deepEqual(
    shape(t2First),
    [['user', '问一'], ['assistant', '答一'], ['user', '问二']],
    'T2 首个请求：上一回合回答在前、自身输入殿后（末条 user）；更晚排队的「问三」仍被 D-47 隔离',
  )
  log.append('model', 'assistant', 'T2', '答二')
  close(log, 'T2')
  dispatch(log, 'T3')
  assert.deepEqual(
    shape(log.deriveMessages(undefined, { activeTurnId: 'T3' })),
    [['user', '问一'], ['assistant', '答一'], ['user', '问二'], ['assistant', '答二'], ['user', '问三']],
    'T3 首个请求：全程对话序',
  )
  // 对照：串行两轮（无排队）——排队回合的首个请求与之逐字节同形
  const serial = new SessionLog('s91h-serial')
  serial.append('user', 'user', 'T1', '问一')
  serial.append('model', 'assistant', 'T1', '答一')
  close(serial, 'T1')
  serial.append('user', 'user', 'T2', '问二') // T1 收口之后才发出
  dispatch(serial, 'T2')
  assert.equal(
    JSON.stringify(serial.deriveMessages(undefined, { activeTurnId: 'T2' })),
    JSON.stringify(t2First),
    '对照：串行 = 对话序，且与排队形态逐字节相等',
  )
})
