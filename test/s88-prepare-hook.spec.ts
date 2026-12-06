/**
 * s88 · 1.27.4 回合装配钩子 runTurn.prepare（S-05 / 2026-12-04 内核与桌面端会话交互复核）
 *
 * 缺口（复核复现实锤）：引导排队回合的 user 事件发出时刻即落链，轮到执行时宿主直接
 * runTurn——召回 / 引用 / 常驻指令对账 / 压缩全部绕过（`queued-turn-memory-recall`
 * 探针：排队 T2 召回 0，随后普通 T3 召回 1）。装配又不能提前到入队时写：注入行是
 * kind='system'，会进当前 turn 后续请求（破坏 D-47 排队隔离红线）。
 *
 * 断言面：
 *  - 钩子位置：循环头取消检查之后、首个请求快照之前，每回合恰一次——钩子内落链的装配
 *    事件进入**首个**请求投影（N1 逐快照自洽）；多步回合不重复执行；
 *  - 装配失败 = 正常 error 收口：turnEnd reason:'error' + detail + stage:'prepare'，
 *    settlement 在场，零请求快照、零模型调用（宿主禁私补 turnEnd——内核单点收口）；
 *  - CarM8Error 保形（code / userHint / retryable / kind）随 stage 一并落 turnEnd meta；
 *  - 已取消回合不装配（零装配零请求）；缺省缺席零新键（既有 error 形态不带 stage）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTurn, type ModelStep } from '../src/loop/stop.ts'
import { CarM8Error } from '../src/runtime-core/errors.ts'
import { SessionLog } from '../src/session/log.ts'

/** 排队形态的链：会话 system + 引导 user（发出时刻已落链，未闭合） */
function queuedLog(): SessionLog {
  const log = new SessionLog('s88')
  log.append('runtime', 'system', 'system', '会话级提示')
  log.append('user', 'user', 'T2', '排队的那条消息')
  return log
}

function turnEndOf(log: SessionLog, turnId: string): Record<string, unknown> {
  const e = log.events.find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
  assert.ok(e, `turnEnd ${turnId} 在链`)
  return e.meta as Record<string, unknown>
}

test('s88: 钩子在首个请求快照之前执行一次——装配事件进入首个请求投影（N1 自洽），多步不重复', async () => {
  const log = queuedLog()
  let prepareCalls = 0
  const seenAtCall: Array<Array<{ role: string; content?: unknown }>> = []
  let step = 0
  const model = async (): Promise<ModelStep> => {
    // 模型调用时刻的请求投影（= 内核刚落的快照口径——同参 deriveMessages）
    seenAtCall.push(log.deriveMessages(log.events.length, { activeTurnId: 'T2' }))
    step++
    if (step === 1) return { stopReason: 'toolUse', toolCalls: [{ id: 'c1', tool: 'probe', args: {} }] }
    return { stopReason: 'stop', text: '好的' }
  }
  const result = await runTurn({
    log,
    turnId: 'T2',
    model,
    tools: new Map([['probe', { declaredSideEffect: 'readonly', run: async () => 'ok' }]]),
    prepare: () => {
      prepareCalls++
      log.append('user', 'system', 'system', '[装配] 相关记忆：部署窗口周五', { injection: 'memory-recall' })
    },
  })
  assert.equal(result.reason, 'completed')
  assert.equal(prepareCalls, 1, '每回合恰一次（多步回合不重复装配）')
  assert.equal(log.stats().snapshots, 2, '两步 = 两个请求快照')
  const first = seenAtCall[0]!
  assert.deepEqual(
    first.map((m) => [m.role, m.content]),
    [
      ['system', '会话级提示'],
      ['user', '排队的那条消息'],
      ['system', '[装配] 相关记忆：部署窗口周五'],
    ],
    '装配事件落在首个请求内（钩子先于首个快照）',
  )
  assert.ok(seenAtCall[1]!.some((m) => m.content === '[装配] 相关记忆：部署窗口周五'), '后续步请求照带装配事件（链前缀投影）')
  assert.equal(log.assertModelVisibleLogged().ok, true, 'N1：全部快照与日志前缀投影逐字节一致')
})

test('s88: 异步钩子——装配完成前不发首个请求', async () => {
  const log = queuedLog()
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const runP = runTurn({
    log,
    turnId: 'T2',
    model: async () => { order.push('model'); return { stopReason: 'stop', text: 'ok' } },
    tools: new Map(),
    prepare: async () => {
      order.push('prepare:start')
      await gate
      order.push('prepare:end')
      log.append('user', 'system', 'system', '异步装配完成', { injection: 'persona' })
    },
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(order, ['prepare:start'], '装配挂起期间零模型调用、零请求快照')
  assert.equal(log.stats().snapshots, 0)
  release()
  const result = await runP
  assert.equal(result.reason, 'completed')
  assert.deepEqual(order, ['prepare:start', 'prepare:end', 'model'], '首个请求在装配落定之后')
  assert.equal(log.assertModelVisibleLogged().ok, true)
})

test('s88: 装配失败 = 正常 error 收口（turnEnd error + detail + stage prepare + settlement；零请求零模型调用）', async () => {
  const log = queuedLog()
  let modelCalls = 0
  const result = await runTurn({
    log,
    turnId: 'T2',
    model: async () => { modelCalls++; return { stopReason: 'stop', text: 'x' } },
    tools: new Map(),
    prepare: () => { throw new Error('CAR-E-DESKTOP: 附件读取失败（notes.md）——ENOENT（fail-visible 禁静默跳过）') },
  })
  assert.equal(result.reason, 'error')
  assert.equal(result.steps, 0, '装配失败 = 一步未走')
  assert.equal(modelCalls, 0, '零模型调用')
  assert.equal(log.stats().snapshots, 0, '零请求快照')
  const meta = turnEndOf(log, 'T2')
  assert.equal(meta['reason'], 'error')
  assert.match(String(meta['detail']), /CAR-E-DESKTOP: 附件读取失败/, '错误原文进 turnEnd detail（用户可见可审计）')
  assert.equal(meta['stage'], 'prepare', '装配失败可分型（stage=prepare）')
  assert.ok(
    log.events.some((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'settlement'),
    'settlement 回执在 turnEnd 之前落链（既有收口序不变）',
  )
})

test('s88: CarM8Error 保形——code / userHint / retryable / kind 随 stage 一并进 turnEnd meta', async () => {
  const log = queuedLog()
  const result = await runTurn({
    log,
    turnId: 'T2',
    model: async () => ({ stopReason: 'stop', text: 'x' }),
    tools: new Map(),
    prepare: () => { throw new CarM8Error('A080001', 'CAR-E-CRED-MISSING', '未找到模型服务凭据', '请运行 car doctor', false) },
  })
  assert.equal(result.reason, 'error')
  const meta = turnEndOf(log, 'T2')
  assert.equal(meta['code'], 'A080001')
  assert.equal(meta['userHint'], '请运行 car doctor')
  assert.equal(meta['retryable'], false)
  assert.equal(meta['stage'], 'prepare')
})

test('s88: 循环头已取消 → 钩子不执行（零装配零请求）；缺省缺席 → 既有 error 形态不带 stage', async () => {
  // 已取消
  const cancelled = queuedLog()
  let prepareCalls = 0
  let modelCalls = 0
  const r1 = await runTurn({
    log: cancelled,
    turnId: 'T2',
    model: async () => { modelCalls++; return { stopReason: 'stop', text: 'x' } },
    tools: new Map(),
    signal: { aborted: true },
    prepare: () => { prepareCalls++ },
  })
  assert.equal(r1.reason, 'aborted')
  assert.equal(prepareCalls, 0, '已取消回合不装配')
  assert.equal(modelCalls, 0)
  assert.equal(cancelled.stats().snapshots, 0)
  // 缺省缺席：模型请求失败的既有 error 收口零新键
  const plain = queuedLog()
  await runTurn({
    log: plain,
    turnId: 'T2',
    model: async () => { throw new Error('CAR-E-LLM-UNREACHABLE: socket hang up') },
    tools: new Map(),
  })
  const meta = turnEndOf(plain, 'T2')
  assert.equal(meta['reason'], 'error')
  assert.equal('stage' in meta, false, '既有 error 形态零新键（stage 仅装配失败出现）')
})
