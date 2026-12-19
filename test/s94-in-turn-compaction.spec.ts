/**
 * 1.29 候选 · 回合内压缩四项内核加法（S94；《桌面端连续执行与可读进度-详细设计-2026-12-18》§13.10）
 *
 * 四项都是加法，缺省行为逐字节不变（每个加法各带兼容线守卫）：
 *  - K-1 步前检查钩子：runTurn 可选项 beforeStep——每一步的请求快照之前执行；抛错不收口回合，
 *    turnEnd 带 beforeStepFailed:true（§13.4 / §13.7）
 *  - K-2 按步保护：planCompaction / applyCompaction 回合内模式——保护活动回合最近 N 步；本回合的
 *    用户原话、常驻注入与落在折叠区间内的排队输入保留为原文（keptInputs）；compact 事件带 mode 等
 *    尾键；投影 = 前序摘要顺延 + 回合内摘要 + 保留原文的事件 + 近 N 步；shouldCompact 跳过摘要请求的
 *    用量（§13.5 / §13.9）
 *  - K-3 工具结果修剪事件：pruneToolResults 追加一条 tool/prune 对象叙事（EventKind 零新增），
 *    投影在原位换成「前 head + 标记 + 后 tail」；原始事件不改写（§13.6）
 *  - K-4 超窗重试：context-limit-suspect 失败时先调用恢复回调，返回 true = 重试同一步（步数不变），
 *    每回合至多 1 次；turnEnd 带 contextRetry（§13.8）
 *
 * 清单口径（实现前定稿，2026-12-19）：K-2 含「触发判定跳过摘要请求的用量」（§13.9 明列）；
 * llm.compaction.thresholdRatio 按 Q-CR11 默认建议「开放」登记（内核只校验透传，比例线由宿主折算）；
 * K-4 只处理抛出形态（chatStep 对 error 终止恒抛出，ModelStep 无 error 字段——非抛出形态没有生产方）。
 *
 * 链形态事实（真实链实测，2026-12-19）：chatStep 先落 usage 再落 thinking / assistant——**每次响应在链上
 * 以 usage 事件开头**；步边界以响应侧首个事件为准（usage 缺席时以「非响应事件之后的首个 thinking /
 * assistant」兜底；纯 toolCall 响应并入上一步）。设计稿假设的「每步一条 assistant 事件」不成立
 * （样本 5 步仅 1 条 assistant）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLog, type SessionEvent } from '../src/session/log.ts'
import * as compact from '../src/session/compact.ts'
import { runTurn, TurnAborted, type ModelStep, type ToolDef } from '../src/loop/stop.ts'
import { CarM8Error } from '../src/runtime-core/errors.ts'
import { loadCarConfig } from '../src/load/config.ts'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const usagePayload = (n: number) => ({ model: 'm', adapterId: 'openai-compat', input: 1000 + n, output: 10, cacheRead: 0, cacheCreation: 0, providerRaw: {} })

/** 一步：usage（响应起点）→ thinking → assistant →（可选）toolCall + toolResult */
function step(log: SessionLog, turnId: string, n: number, opts: { resultChars?: number; result?: unknown } = {}): void {
  log.append('runtime', 'usage', turnId, usagePayload(n))
  log.append('model', 'thinking', turnId, `思考 ${turnId}-${n}`)
  log.append('model', 'assistant', turnId, `文本 ${turnId}-${n}`)
  if (opts.resultChars !== undefined || opts.result !== undefined) {
    log.append('model', 'toolCall', turnId, { id: `c${turnId}-${n}`, tool: 'fs_read', args: { p: n } })
    log.append('plugin', 'toolResult', turnId, { id: `c${turnId}-${n}`, result: opts.resultChars !== undefined ? 'x'.repeat(opts.resultChars) : opts.result })
  }
}

/** 基础链：首个 system + 一个已闭合的历史回合 T1 +（可选）本回合装配注入 + 活动回合 T2 的 user 与 N 步 */
function buildActive(opts: { steps: number; userChars?: number; injections?: number } = { steps: 10 }): { log: SessionLog; t2User: string; stepSeq: number[] } {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '历史问题')
  step(log, 'T1', 1)
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  for (let i = 1; i <= (opts.injections ?? 0); i++) log.append('user', 'system', 'system', `常驻注入 ${i}`, { injection: 'persona' })
  const t2User = '任务原话' + (opts.userChars ? '。' + '长'.repeat(opts.userChars - 4) : '')
  log.append('user', 'user', 'T2', t2User)
  const stepSeq: number[] = []
  for (let n = 1; n <= opts.steps; n++) {
    stepSeq.push(log.events.length)
    step(log, 'T2', n)
  }
  return { log, t2User, stepSeq }
}

const turnEndOf = (log: SessionLog, turnId: string) => log.events.find((e) => e.kind === 'turnEnd' && e.turnId === turnId)!
const metaOf = (log: SessionLog, turnId: string) => turnEndOf(log, turnId).meta as Record<string, unknown>
const noop: ToolDef = { declaredSideEffect: 'readonly', run: async () => 'ok' }
const tools = () => new Map<string, ToolDef>([['noop', noop]])
/** 两步工具调用后收口（计数器须先复位） */
const toolCalls = { n: 1 }
const toolSteps = async (): Promise<ModelStep> => {
  const n = toolCalls.n++
  return n <= 2 ? { stopReason: 'toolUse', toolCalls: [{ id: `a${n}`, tool: 'noop', args: {} }] } : { stopReason: 'stop', text: 'done' }
}

// ==================== K-1 步前检查钩子 ====================

test('S94-1 K-1：beforeStep 在每一步的请求快照之前执行——钩子落链的事件进入该步请求；无失败时 turnEnd 无新键', async () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '任务')
  const seen: string[] = []
  toolCalls.n = 1
  const r = await runTurn({
    log, turnId: 'T1', model: async () => {
      seen.push(String(log.deriveMessages(log.events.length, { activeTurnId: 'T1' }).filter((m) => m.role === 'system').at(-1)?.content))
      return toolSteps()
    }, tools: tools(), preset: { mode: 'full' },
    beforeStep: ({ step: n }) => { log.append('user', 'system', 'system', `marker-${n}`) },
  })
  assert.equal(r.reason, 'completed')
  assert.deepEqual(seen, ['marker-1', 'marker-2', 'marker-3'], '每一步的请求都带上该步钩子刚落的事件（钩子先于快照）')
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true }, 'N1：全部快照与日志前缀投影逐字节一致')
  assert.equal('beforeStepFailed' in metaOf(log, 'T1'), false)
})

test('S94-2 K-1：钩子抛错不收口回合——回合继续跑完，turnEnd 带 beforeStepFailed:true', async () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '任务')
  let hookCalls = 0
  let calls = 0
  toolCalls.n = 1
  const r = await runTurn({
    log, turnId: 'T1', model: async () => { calls++; return toolSteps() }, tools: tools(), preset: { mode: 'full' },
    beforeStep: () => { hookCalls++; if (hookCalls === 2) throw new Error('压缩无可折叠区间') },
  })
  assert.deepEqual([r.reason, r.steps, calls, hookCalls], ['completed', 3, 3, 3], '钩子失败的那一步照常请求，后续步继续')
  assert.equal(metaOf(log, 'T1')['beforeStepFailed'], true)
  assert.equal(metaOf(log, 'T1')['reason'], 'completed')
  assert.equal(log.assertModelVisibleLogged().ok, true)
})

test('S94-3 守卫：装配钩子（prepare）抛错仍以 error + stage:prepare 收口，且不再进入步前钩子', async () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'user', 'T1', '任务')
  let hookCalls = 0
  let modelCalls = 0
  const r = await runTurn({
    log, turnId: 'T1', model: async () => { modelCalls++; return { stopReason: 'stop' } }, tools: tools(), preset: { mode: 'full' },
    prepare: () => { throw new Error('装配失败') },
    beforeStep: () => { hookCalls++ },
  })
  assert.deepEqual([r.reason, modelCalls, hookCalls], ['error', 0, 0])
  assert.equal(metaOf(log, 'T1')['stage'], 'prepare')
})

test('S94-4 守卫：循环头已取消的回合不执行步前钩子（零请求零钩子）', async () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'user', 'T1', '任务')
  let hookCalls = 0
  const r = await runTurn({
    log, turnId: 'T1', model: async () => ({ stopReason: 'stop' }), tools: tools(), preset: { mode: 'full' },
    signal: { aborted: true }, beforeStep: () => { hookCalls++ },
  })
  assert.deepEqual([r.reason, hookCalls], ['aborted', 0])
})

test('S94-5 兼容线：不传 beforeStep / recover 时 turnEnd 键集与链形态逐字节不变', async () => {
  const run = async () => {
    const log = new SessionLog('S-s94')
    log.append('user', 'system', 'sys', 'You are CAR.')
    log.append('user', 'user', 'T1', '任务')
    toolCalls.n = 1
    await runTurn({ log, turnId: 'T1', tools: tools(), preset: { mode: 'full' }, model: async () => toolSteps() })
    return log
  }
  const a = await run()
  const b = await run()
  assert.deepEqual(a.events.map((e) => [e.actor, e.kind, e.turnId, e.payload, e.meta]), b.events.map((e) => [e.actor, e.kind, e.turnId, e.payload, e.meta]))
  assert.deepEqual(Object.keys(turnEndOf(a, 'T1').meta ?? {}), ['reason'], '仅既有键（无 beforeStepFailed / contextRetry）')
})

test('S94-6 K-1：钩子抛 TurnAborted = 取消语义——按 aborted 收口（不被「失败只告警」吞掉）', async () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'user', 'T1', '任务')
  let calls = 0
  const r = await runTurn({
    log, turnId: 'T1', model: async () => { calls++; return { stopReason: 'stop' } }, tools: tools(), preset: { mode: 'full' },
    beforeStep: () => { throw new TurnAborted('before-request') },
  })
  assert.deepEqual([r.reason, calls], ['aborted', 0])
  assert.equal(metaOf(log, 'T1')['abortedAt'], 'before-request')
  assert.equal('beforeStepFailed' in metaOf(log, 'T1'), false, '取消不是钩子失败')
})

test('S94-7 K-1：异步钩子执行期间被取消 → 不再发出请求，按 aborted（before-request）收口', async () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'user', 'T1', '任务')
  const signal = { aborted: false }
  let calls = 0
  const r = await runTurn({
    log, turnId: 'T1', model: async () => { calls++; return { stopReason: 'stop' } }, tools: tools(), preset: { mode: 'full' }, signal,
    beforeStep: () => { signal.aborted = true },
  })
  assert.deepEqual([r.reason, r.steps, calls], ['aborted', 0, 0])
  assert.equal(metaOf(log, 'T1')['abortedAt'], 'before-request')
})

test('S94-8 K-1：同步钩子不让出——首个请求与不传钩子时同拍（宿主既有时序不变）；异步钩子返回 Promise 才等待', async () => {
  // runTurn 是 async 函数：返回时刻 = 首个真正让出点之前已同步跑过的部分——此刻模型回调是否已被调用
  const boot = (beforeStep?: () => void | Promise<void>) => {
    const log = new SessionLog('S-s94')
    log.append('user', 'user', 'T1', '任务')
    const seen = { modelCalls: 0 }
    const pending = runTurn({
      log, turnId: 'T1', model: async () => { seen.modelCalls++; return { stopReason: 'stop' } }, tools: tools(), preset: { mode: 'full' }, beforeStep,
    })
    return { pending, callsAtReturn: seen.modelCalls }
  }
  const plain = boot()
  await plain.pending
  assert.equal(plain.callsAtReturn, 1, '不传钩子：首个请求在 runTurn 调用的同一同步段内发出（既有形态——宿主「发送的同一拍请求已在途」依赖于此）')
  const sync = boot(() => {})
  await sync.pending
  assert.equal(sync.callsAtReturn, 1, '同步钩子：不多让出一个微任务（await void 也会让出）——与不传钩子同拍')
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const asyncHook = boot(() => gate)
  const callsAtReturn = asyncHook.callsAtReturn
  release()
  await asyncHook.pending
  assert.equal(callsAtReturn, 0, '异步钩子：请求等钩子完成之后才发出')
})

test('S94-9 K-1 反例（U8 定案）：同一个压缩动作放在模型回调里 = 实际发出的请求与请求快照错位；放在步前钩子里 = 一致', async () => {
  const boot = (inHook: boolean) => {
    const log = new SessionLog('S-s94')
    log.append('user', 'system', 'sys', 'You are CAR.')
    log.append('user', 'user', 'T1', '历史问题')
    log.append('model', 'assistant', 'T1', '历史回答')
    log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
    log.append('user', 'user', 'T2', '当前任务')
    const seen = { summaryAtEntry: false, summaryAtSend: false }
    const compactNow = () => { compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } }) }
    const model = async (): Promise<ModelStep> => {
      // 回调入口的投影 = 内核刚落定的请求快照口径（快照之后链未变）；chatStep 就在此刻按日志投影出实际请求
      const project = () => JSON.stringify(log.deriveMessages(log.events.length, { activeTurnId: 'T2' })).includes('[回合内压缩摘要]')
      seen.summaryAtEntry = project()
      if (!inHook) compactNow() // 反例：在模型回调里追加压缩事件
      seen.summaryAtSend = project()
      return { stopReason: 'stop' }
    }
    return { log, seen, opts: { log, turnId: 'T2', tools: tools(), preset: { mode: 'full' }, model, ...(inHook ? { beforeStep: () => { compactNow() } } : {}) } as Parameters<typeof runTurn>[0] }
  }
  const wrong = boot(false)
  await runTurn(wrong.opts)
  assert.deepEqual([wrong.seen.summaryAtEntry, wrong.seen.summaryAtSend], [false, true], '回调入口（= 快照口径）看不到摘要，而实际发出的请求带上了——请求与快照错位（N1 破）：检查点必须排在快照之前')
  const right = boot(true)
  await runTurn(right.opts)
  assert.deepEqual([right.seen.summaryAtEntry, right.seen.summaryAtSend], [true, true], '钩子里落链：快照与实际请求一致')
  assert.deepEqual(right.log.assertModelVisibleLogged(), { ok: true })
})

// ==================== K-2 按步保护 ====================

test('S94-10 K-2：回合内压缩按步保护——活动回合最近 8 步原文保留，前 2 步与更早回合折叠；旧签名不变', () => {
  const { log, stepSeq } = buildActive({ steps: 10 })
  const plan = compact.planCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  assert.equal(plan.compactedUpTo, stepSeq[2], '边界 = 第 3 步的 usage（响应起点）')
  assert.equal(compact.planCompaction(log, { inTurn: { turnId: 'T2' } }).compactedUpTo, stepSeq[2], '缺省保护 8 步')
  assert.deepEqual([plan.inTurn?.compactedSteps, plan.inTurn?.keptInputs], [2, []])
  assert.equal(plan.compactedTurns, 2, 'T1 + T2 的前半段')
  assert.ok(plan.events.some((e) => e.kind === 'assistant' && e.payload === '文本 T2-2'))
  assert.ok(!plan.events.some((e) => e.kind === 'assistant' && e.payload === '文本 T2-3'))
  // 旧签名（数字）行为不变：保护最近 2 个回合 → T1 与 T2 全在保护段 → NORANGE
  assert.throws(() => compact.planCompaction(log, 2), /CAR-E-COMPACT-NORANGE/)
  const legacyPlan = compact.planCompaction(log, 1)
  assert.equal(legacyPlan.compactedUpTo, log.events.find((e) => e.turnId === 'T2')!.seq, '旧签名：保护最近 1 回合 = T2 之前全部可折叠')
  assert.equal('inTurn' in legacyPlan, false, '旧签名返回形态无新键')
})

test('S94-11 K-2：活动回合不足 N+1 步 = 整回合保护，只折叠更早回合；折叠区间内只剩保留原文的事件 = NORANGE', () => {
  const a = buildActive({ steps: 3 })
  const u = a.log.events.find((e) => e.turnId === 'T2')!
  const plan = compact.planCompaction(a.log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  assert.equal(plan.compactedUpTo, u.seq, '边界 = 本回合首个事件')
  assert.deepEqual([plan.inTurn?.compactedSteps, plan.compactedTurns], [0, 1])
  const b = buildActive({ steps: 3 })
  compact.applyCompaction(b.log, { protectLastTurns: 1 }) // 先把 T1 折叠掉
  assert.throws(() => compact.planCompaction(b.log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } }), /CAR-E-COMPACT-NORANGE/)
})

test('S94-11b K-2：步边界按真实链形态判定——usage 起点优先；usage 缺席以 thinking/assistant 兜底；纯 toolCall 响应并入上一步', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '问')
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '任务')
  const tc = (id: string) => { log.append('model', 'toolCall', 'T2', { id, tool: 'fs_read', args: {} }); log.append('plugin', 'toolResult', 'T2', { id, result: 'r' }) }
  step(log, 'T2', 1) // R1：usage → thinking → assistant
  tc('c1')
  const r2Thinking = log.append('model', 'thinking', 'T2', '无 usage 的响应').seq // R2：无 usage（网关不回用量的形态）
  log.append('model', 'assistant', 'T2', '文本 T2-2')
  tc('c2')
  tc('c3') // R3：纯 toolCall 响应（无 usage / thinking / assistant）——并入上一步
  const r4Usage = log.append('runtime', 'usage', 'T2', usagePayload(4)).seq // R4
  tc('c4')
  for (let n = 5; n <= 10; n++) { log.append('runtime', 'usage', 'T2', usagePayload(n)); tc(`c${n}`) } // R5..R10
  // 计步：R1 / R2(+R3) / R4 / R5..R10 = 9 步 → 保护最近 8 步 = 从 R2 起
  const plan = compact.planCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  assert.equal(plan.compactedUpTo, r2Thinking)
  assert.deepEqual([plan.inTurn?.compactedSteps, plan.inTurn?.keptInputs], [1, []])
  const plan7 = compact.planCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 7 } })
  assert.equal(plan7.compactedUpTo, r4Usage, '保护 7 步 = 从 R4 起（R3 不单独计步）')
  // 摘要请求的用量（purpose=compaction）不是回合的响应——不占步位：追加它 + 一步真响应，边界只前移一步（到 R4）
  log.append('runtime', 'usage', 'T2', { ...usagePayload(0), purpose: 'compaction' })
  log.append('runtime', 'usage', 'T2', usagePayload(11))
  tc('c11')
  assert.equal(compact.planCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } }).compactedUpTo, r4Usage)
})

test('S94-11d K-2：protectLastSteps=0 = 边界落在最后一步的起点（该步自身保留）；折叠区间内只剩保留原文的事件 = NORANGE', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T2', '当前任务')
  log.append('user', 'system', 'system', '常驻注入 1')
  const starts: number[] = []
  for (let n = 1; n <= 3; n++) { starts.push(log.events.length); step(log, 'T2', n) }
  const plan = compact.planCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 0 } })
  assert.deepEqual([plan.compactedUpTo, plan.inTurn?.compactedSteps], [starts[2], 2])
  const one = new SessionLog('S-s94-one')
  one.append('user', 'system', 'sys', 'You are CAR.')
  one.append('user', 'user', 'T2', '当前任务')
  one.append('user', 'system', 'system', '常驻注入 1')
  step(one, 'T2', 1)
  assert.throws(() => compact.planCompaction(one, { inTurn: { turnId: 'T2', protectLastSteps: 0 } }), /CAR-E-COMPACT-NORANGE: 回合内折叠区间.*只剩保留为原文的事件/)
})

test('S94-11c K-2：活动回合尚无响应（首个请求之前）——只折叠更早回合，本回合用户原话保留为末条消息', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '历史问题')
  step(log, 'T1', 1)
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  const u = log.append('user', 'user', 'T2', '当前任务').seq
  const plan = compact.planCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  assert.deepEqual([plan.compactedUpTo, plan.inTurn?.compactedSteps, plan.compactedTurns], [u, 0, 1])
  const ev = compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  // 压缩之后首个 system 不再出投影（会话级提示由宿主另行提供——常规压缩同形态）
  assert.deepEqual(log.deriveMessages(undefined, { activeTurnId: 'T2' }).map((m) => [m.role, m.content]), [['system', (ev.payload as { summary: string }).summary], ['user', '当前任务']])
})

test('S94-12 K-2：compact 事件尾键 mode/turnId/compactedSteps/keptInputs；缺省压缩无这些键（逐字节不变）', () => {
  const { log } = buildActive({ steps: 10 })
  const ev = compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  const p = ev.payload as Record<string, unknown>
  assert.deepEqual(Object.keys(p).sort(), ['compactedEvents', 'compactedSteps', 'compactedTurns', 'compactedUpTo', 'keptInputs', 'mode', 'summary', 'turnId'])
  assert.deepEqual([p['mode'], p['turnId'], p['compactedSteps'], p['keptInputs']], ['in-turn', 'T2', 2, []])
  assert.equal(ev.turnId, 'compaction', '事件归属沿用 compaction（不混入回合级扫描）')
  const legacy = new SessionLog('S-s94-legacy')
  legacy.append('user', 'system', 'sys', 'You are CAR.')
  legacy.append('user', 'user', 'T1', '问一')
  legacy.append('model', 'assistant', 'T1', '答一')
  legacy.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  legacy.append('user', 'user', 'T2', '问二')
  const plain = compact.applyCompaction(legacy, { protectLastTurns: 1 }).payload as Record<string, unknown>
  assert.deepEqual(Object.keys(plain).sort(), ['compactedEvents', 'compactedTurns', 'compactedUpTo', 'summary'])
})

test('S94-13 K-2：投影 = [回合内摘要] + 本回合常驻注入与用户原话（完整不截断）+ 最近 8 步原文；更早回合消失；N1 逐快照自洽', () => {
  const { log, t2User } = buildActive({ steps: 10, userChars: 300, injections: 2 })
  const before = JSON.stringify(log.snapshotModelRequest({ activeTurnId: 'T2' }).request)
  const ev = compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  assert.equal(log.verifyChain(), null)
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
  assert.equal(JSON.stringify(log.deriveMessages(ev.seq, { activeTurnId: 'T2' })), before, '压缩之前的前缀投影 = 压缩前快照（全量形态）')
  const msgs = log.deriveMessages(undefined, { activeTurnId: 'T2' })
  assert.deepEqual(msgs.slice(0, 4).map((m) => m.role), ['system', 'system', 'system', 'user'])
  assert.equal(msgs[0]!.content.includes('[回合内压缩摘要]'), true)
  assert.equal(msgs[1]!.content, '常驻注入 1')
  assert.equal(msgs[2]!.content, '常驻注入 2')
  assert.equal(msgs[3]!.content, t2User, '用户原话完整保留（300 字不截断）')
  assert.deepEqual(msgs.slice(4).map((m) => m.content), Array.from({ length: 8 }, (_, i) => `文本 T2-${i + 3}`), '最近 8 步原文按序保留')
  assert.equal(msgs.some((m) => m.content === '历史问题'), false, '更早回合不再是活消息（进了摘要）')
})

test('S94-13b K-2：前序摘要顺延保留——回合开始前的常规摘要不因回合内压缩而从上下文消失', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '问一')
  log.append('model', 'assistant', 'T1', '答一')
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T1b', '问二')
  log.append('model', 'assistant', 'T1b', '答二')
  log.append('runtime', 'turnEnd', 'T1b', null, { reason: 'completed' })
  log.append('user', 'user', 'T3', '当前任务')
  log.append('user', 'system', 'system', '常驻注入 1')
  const regular = compact.applyCompaction(log, { protectLastTurns: 1 }) // 回合开始前的压缩
  const stepSeq: number[] = []
  for (let n = 1; n <= 10; n++) { stepSeq.push(log.events.length); step(log, 'T3', n) }
  const inTurnEv = compact.applyCompaction(log, { inTurn: { turnId: 'T3', protectLastSteps: 8 } })
  const inTurn = inTurnEv.payload as { compactedUpTo: number; summary: string }
  assert.equal(inTurn.compactedUpTo, stepSeq[2])
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
  const msgs = log.deriveMessages(undefined, { activeTurnId: 'T3' })
  assert.deepEqual(msgs.slice(0, 5).map((m) => [m.role, m.content]), [
    ['system', (regular.payload as { summary: string }).summary], // 常规摘要原文顺延保留
    ['system', inTurn.summary],
    ['user', '当前任务'],
    ['system', '常驻注入 1'],
    ['assistant', '文本 T3-3'],
  ])
})

test('S94-13c K-2：含派发叙事的链形态（桌面排队回合）——本回合的派发前输入保留并锚定到装配注入之后', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '历史问题')
  step(log, 'T1', 1)
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '排队后派发的任务') // 派发前输入
  log.append('runtime', 'system', 'T2', { type: 'turn/dispatch' })
  log.append('user', 'system', 'system', '召回 1')
  log.append('user', 'system', 'system', '召回 2')
  for (let n = 1; n <= 10; n++) step(log, 'T2', n)
  const before = JSON.stringify(log.snapshotModelRequest({ activeTurnId: 'T2' }).request)
  const ev = compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  assert.equal(JSON.stringify(log.deriveMessages(ev.seq, { activeTurnId: 'T2' })), before)
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
  const msgs = log.deriveMessages(undefined, { activeTurnId: 'T2' })
  assert.deepEqual(msgs.map((m) => m.content).slice(0, 4), [(ev.payload as { summary: string }).summary, '召回 1', '召回 2', '排队后派发的任务'])
  assert.equal(msgs.at(-1)!.content, '文本 T2-10')
})

test('S94-14 K-2：摘要输入不含保留为原文的事件（注入行 / 本回合用户原话 / 排队输入）；摘要带回合内压缩头', () => {
  const { log } = buildActive({ steps: 10, userChars: 300, injections: 2 })
  let received: readonly SessionEvent[] = []
  const ev = compact.applyCompaction(log, {
    inTurn: { turnId: 'T2', protectLastSteps: 8 },
    summarize: (events) => { received = events; return 'SUMMARY' },
  })
  const summary = (ev.payload as { summary: string }).summary
  assert.equal(summary.startsWith('[回合内压缩摘要]') && summary.includes('SUMMARY'), true, '注入摘要器的产物前加内核头行')
  assert.equal(received.some((e) => e.kind === 'user' && e.turnId === 'T2'), false)
  assert.equal(received.some((e) => e.kind === 'system' && e.payload === '常驻注入 1'), false)
  assert.ok(received.some((e) => e.kind === 'user' && e.turnId === 'T1'), '历史回合的用户消息照常进摘要输入')
  const d = buildActive({ steps: 10, userChars: 300, injections: 2 })
  const s2 = String((compact.applyCompaction(d.log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } }).payload as { summary: string }).summary)
  assert.ok(s2.startsWith('[回合内压缩摘要]'))
  assert.equal(s2.includes(d.t2User.slice(0, 50)), false, '用户原话已保留为活消息，不再重复进摘要')
  // 注入摘要器的产物为空 = fail-visible（内核头行不得把空摘要撑成非空）；零落链
  const e = buildActive({ steps: 10 })
  const n = e.log.events.length
  assert.throws(() => compact.applyCompaction(e.log, { inTurn: { turnId: 'T2', protectLastSteps: 8 }, summarize: () => '   ' }), /CAR-E-COMPACT-SUMMARY/)
  assert.equal(e.log.events.length, n, '拒绝时零落链')
})

test('S94-21 K-2：planCompaction 回合内模式可先于落链取到折叠区间与保留集合（inTurn.keptSeqs）——宿主据此准备模型生成的摘要；纯函数零落链', () => {
  const { log, stepSeq } = buildActive({ steps: 10, userChars: 300, injections: 2 })
  const n = log.events.length
  const plan = compact.planCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  assert.equal(log.events.length, n, '纯函数：零落链')
  assert.deepEqual([plan.compactedUpTo, plan.inTurn?.turnId, plan.inTurn?.compactedSteps], [stepSeq[2], 'T2', 2], '边界 = 第 3 步起点（最近 8 步保留）；完整折叠 2 步')
  assert.ok(Array.isArray(plan.inTurn?.keptSeqs), '保留集合随计划返回（桌面渲染摘要输入时按它剔除）')
  const kept = new Set(plan.inTurn!.keptSeqs)
  for (const seq of kept) {
    const e = plan.events.find((x) => x.seq === seq)!
    assert.ok(e !== undefined && (e.kind === 'system' || (e.kind === 'user' && e.turnId === 'T2')), `保留集合只含本回合原话 / 常驻注入 / 排队输入（seq ${seq}）`)
  }
  assert.equal(kept.has(log.events.find((e) => e.kind === 'system' && e.payload === '常驻注入 1')!.seq), true)
  // plan.events 去掉 keptSeqs = applyCompaction 交给摘要器的同一份清单（单一事实源）
  const summaryInput = plan.events.filter((e) => !kept.has(e.seq)).map((e) => e.seq)
  const d = buildActive({ steps: 10, userChars: 300, injections: 2 })
  let received: readonly SessionEvent[] = []
  compact.applyCompaction(d.log, { inTurn: { turnId: 'T2', protectLastSteps: 8 }, summarize: (events) => { received = events; return 'S' } })
  assert.deepEqual(received.map((e) => e.seq), summaryInput)
  // 缺省（非回合内）压缩：返回形态不变——无 inTurn 键
  const legacy = compact.planCompaction(log, 1)
  assert.equal('inTurn' in legacy, false)
  assert.equal(legacy.events.length > 0, true)
})

test('S94-15 K-2：落在折叠区间内的排队输入保留为原文（keptInputs）——不进摘要，当前回合请求里仍不可见', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '历史问题')
  step(log, 'T1', 1)
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '任务')
  step(log, 'T2', 1)
  const queued = log.append('user', 'user', 'T3', '排在后面的消息').seq // T3 尚未派发
  for (let n = 2; n <= 10; n++) step(log, 'T2', n)
  const p = compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } }).payload as { compactedSteps: number; keptInputs: number[]; summary: string }
  assert.deepEqual([p.compactedSteps, p.keptInputs], [2, [queued]], '边界不被排队输入压回，排队输入保留为原文')
  assert.equal(p.summary.includes('排在后面的消息'), false, '排队输入不进摘要')
  assert.equal(JSON.stringify(log.deriveMessages()).includes('排在后面的消息'), true, '排队输入仍是活消息')
  assert.equal(JSON.stringify(log.deriveMessages(undefined, { activeTurnId: 'T2' })).includes('排在后面的消息'), false, '且不进当前回合的请求（D-47 隔离不变）')
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
})

test('S94-15b K-2：排队输入落在 toolCall 与结果之间——调用与结果同侧成对折叠（不拆散），排队输入保留为原文', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '历史问题')
  step(log, 'T1', 1)
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '任务')
  step(log, 'T2', 1)
  log.append('runtime', 'usage', 'T2', usagePayload(2))
  log.append('model', 'thinking', 'T2', '思考 T2-2')
  log.append('model', 'assistant', 'T2', '文本 T2-2')
  log.append('model', 'toolCall', 'T2', { id: 'c2', tool: 'fs_read', args: {} })
  const queued = log.append('user', 'user', 'T3', '排队消息').seq
  log.append('plugin', 'toolResult', 'T2', { id: 'c2', result: 'ok' })
  const stepSeq: number[] = []
  for (let n = 3; n <= 10; n++) { stepSeq.push(log.events.length); step(log, 'T2', n) }
  const plan = compact.planCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  // 步起点做边界：调用与结果都早于下一步的响应起点 → 同在折叠区间内，不触发工具对回退
  assert.deepEqual([plan.compactedUpTo, plan.inTurn?.compactedSteps, plan.inTurn?.keptInputs], [stepSeq[0], 2, [queued]])
  compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } })
  const msgs = log.deriveMessages()
  assert.equal(msgs.some((m) => m.role === 'toolResult' || (m.role === 'assistant' && m.toolCall)), false, '成对折叠——无悬空的调用或结果')
  assert.deepEqual(msgs.filter((m) => m.role === 'user').map((m) => m.content), ['任务', '排队消息'], '本回合原话与排队输入都是活消息')
  assert.equal(msgs.at(-1)!.content, '文本 T2-10')
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
})

test('S94-16 K-2：重复回合内压缩不越过上次边界——只折叠此后落出保护窗口的步；前次回合内摘要顺延保留', () => {
  const { log, stepSeq } = buildActive({ steps: 10 })
  const first = compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } }).payload as { summary: string }
  for (let n = 11; n <= 14; n++) { stepSeq.push(log.events.length); step(log, 'T2', n) }
  const second = compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } }).payload as Record<string, unknown>
  assert.equal(second['compactedUpTo'], stepSeq[6], '边界 = 第 7 步的 usage（最近 8 步 = 7..14）')
  assert.equal(second['compactedSteps'], 4, '只折叠第 3~6 步')
  assert.equal(log.assertModelVisibleLogged().ok, true)
  const msgs = log.deriveMessages(undefined, { activeTurnId: 'T2' })
  assert.equal(msgs.filter((m) => m.role === 'system' && String(m.content).includes('[回合内压缩摘要]')).length, 2, '两条回合内摘要都在')
  assert.equal(msgs.some((m) => m.content === first.summary), true, '前次摘要原文顺延')
  assert.deepEqual(msgs.filter((m) => m.role === 'assistant').map((m) => m.content), Array.from({ length: 8 }, (_, i) => `文本 T2-${i + 7}`))
})

test('S94-16b K-2：常规压缩 + 两次回合内压缩——三条摘要按序顺延（常规在前，回合内逐条保留）', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '问一')
  log.append('model', 'assistant', 'T1', '答一')
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '当前任务')
  const regular = compact.applyCompaction(log, { protectLastTurns: 1 }).payload as { summary: string }
  const summaries: string[] = []
  for (let n = 1; n <= 14; n++) {
    step(log, 'T2', n)
    if (n === 10 || n === 14) summaries.push((compact.applyCompaction(log, { inTurn: { turnId: 'T2', protectLastSteps: 8 } }).payload as { summary: string }).summary)
  }
  const msgs = log.deriveMessages(undefined, { activeTurnId: 'T2' })
  assert.deepEqual(msgs.filter((m) => m.role === 'system').map((m) => m.content), [regular.summary, ...summaries])
  assert.equal(msgs.filter((m) => m.role === 'assistant').length, 8)
})

test('S94-17 K-2：shouldCompact 跳过摘要请求的用量（purpose:compaction）——压缩之后不会立刻再触发', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '问')
  log.append('runtime', 'usage', 'compaction', { ...usagePayload(1), input: 90_000, purpose: 'compaction' })
  assert.equal(compact.shouldCompact(log, { enabled: true, thresholdEvents: 9999, thresholdTokens: 50_000 }), false, '摘要请求的用量不计入压力事实')
  log.append('runtime', 'usage', 'T1', { ...usagePayload(2), input: 60_000 })
  assert.equal(compact.shouldCompact(log, { enabled: true, thresholdEvents: 9999, thresholdTokens: 50_000 }), true)
  log.append('runtime', 'usage', 'T1', { ...usagePayload(3), input: 10_000 })
  assert.equal(compact.shouldCompact(log, { enabled: true, thresholdEvents: 9999, thresholdTokens: 50_000 }), false, '读的是链上最近一条常规用量')
})

test('S94-18 兼容线：mode 缺席的 compact 事件不触发原文保留——旧链投影逐字节不变；回合内载荷缺字段 fail-visible', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '问一')
  log.append('model', 'assistant', 'T1', '答一')
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '问二')
  log.append('model', 'assistant', 'T2', '答二')
  log.append('runtime', 'compact', 'compaction', { summary: 'S', compactedUpTo: 3, compactedTurns: 1, compactedEvents: 2 })
  assert.deepEqual(log.deriveMessages().map((m) => [m.role, m.content]), [['system', 'S'], ['user', '问二'], ['assistant', '答二']])
  log.append('runtime', 'compact', 'compaction', { summary: 'S2', compactedUpTo: 5, compactedTurns: 1, compactedEvents: 2, mode: 'in-turn' })
  assert.throws(() => log.deriveMessages(), /CAR-E-COMPACT-PAYLOAD/, 'mode 命中而 turnId/compactedSteps/keptInputs 缺席')
})

test('S94-19 配置（Q-CR11）：llm.compaction.thresholdRatio 合法解析；越界 CAR-E-CONFIG；缺省缺席', () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-s94-cfg-'))
  try {
    const okPath = join(dir, 'car.config.json')
    writeFileSync(okPath, JSON.stringify({ llm: { compaction: { enabled: true, thresholdRatio: 0.5 } } }))
    const ok = loadCarConfig({ explicitPath: okPath })
    assert.equal(ok.error, undefined)
    assert.equal(ok.config.llm?.compaction?.thresholdRatio, 0.5)
    for (const bad of [0, 1, 1.5, -0.2]) {
      const badPath = join(dir, `bad-${String(bad).replace('.', '_').replace('-', 'm')}.json`)
      writeFileSync(badPath, JSON.stringify({ llm: { compaction: { thresholdRatio: bad } } }))
      assert.match(loadCarConfig({ explicitPath: badPath }).error ?? '', /CAR-E-CONFIG/, `thresholdRatio=${bad} 越界`)
    }
    const nonePath = join(dir, 'none.json')
    writeFileSync(nonePath, JSON.stringify({ llm: { compaction: { enabled: true } } }))
    assert.equal('thresholdRatio' in (loadCarConfig({ explicitPath: nonePath }).config.llm?.compaction ?? {}), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ==================== K-3 工具结果修剪 ====================

function pruneChain(): { log: SessionLog; big: number } {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T1', '读几个文件')
  log.append('model', 'toolCall', 'T1', { id: 'big', tool: 'fs_read', args: { path: 'a' } })
  const big = log.append('plugin', 'toolResult', 'T1', { id: 'big', result: 'x'.repeat(10_000) }).seq
  log.append('model', 'toolCall', 'T1', { id: 'small', tool: 'fs_read', args: { path: 'b' } })
  log.append('plugin', 'toolResult', 'T1', { id: 'small', result: 'short' })
  log.append('model', 'toolCall', 'T1', { id: 'err', tool: 'fs_read', args: { path: 'c' } })
  log.append('plugin', 'toolResult', 'T1', { id: 'err', error: 'boom ' + 'y'.repeat(9_000) })
  log.append('model', 'toolCall', 'T1', { id: 'threw', tool: 'fs_read', args: { path: 'd' } })
  log.append('plugin', 'toolResult', 'T1', { id: 'threw', result: 'y'.repeat(10_000), error: 'boom' }) // 带 error 键 = 失败结果
  return { log, big }
}

test('S94-30 K-3：pruneToolResults 只修剪超限的成功结果——一次调用追加一条 tool/prune 叙事；原事件逐字节不变', () => {
  const { log, big } = pruneChain()
  const before = log.events.map((e) => JSON.stringify(e))
  assert.equal(typeof compact.pruneToolResults, 'function')
  assert.deepEqual(compact.pruneToolResults(log, { turnId: 'T1' }), [{ seq: big, chars: 10_000 }])
  assert.equal(log.events.length, before.length + 1, '只追加一条叙事')
  for (let i = 0; i < before.length; i++) assert.equal(JSON.stringify(log.events[i]), before[i])
  assert.equal(log.verifyChain(), null)
  const n = log.events.at(-1)!
  assert.deepEqual([n.kind, n.actor, n.turnId], ['system', 'runtime', 'T1'])
  assert.deepEqual(n.payload, { type: 'tool/prune', headChars: 4096, tailChars: 1024, targets: [{ seq: big, chars: 10_000 }] })
})

test('S94-31 K-3：投影在原位替换为「前 4096 + 标记 + 后 1024」；修剪事件之前的快照仍见原文（N1）', () => {
  const { log } = pruneChain()
  const snapshot = JSON.stringify(log.snapshotModelRequest().request)
  compact.pruneToolResults(log, { turnId: 'T1' })
  const narrativeSeq = log.events.at(-1)!.seq
  assert.equal(JSON.stringify(log.deriveMessages(narrativeSeq)), snapshot, '修剪叙事之前的前缀投影 = 修剪前快照（原文）')
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
  const results = log.deriveMessages().filter((m) => m.role === 'toolResult').map((m) => m.content as { id: string; result?: unknown; error?: string })
  assert.deepEqual(results.map((r) => r.id), ['big', 'small', 'err', 'threw'], '工具结果条数与顺序不变（配对不破）')
  const pruned = String(results[0]!.result)
  assert.equal(pruned.startsWith('x'.repeat(4096)), true)
  assert.equal(pruned.endsWith('x'.repeat(1024)), true)
  assert.ok(pruned.includes('已精简') && pruned.includes('10000'), '标记写明原长度')
  assert.equal(results[1]!.result, 'short')
  assert.equal(results[2]!.result, undefined, '错误结果不修剪')
  assert.equal(String(results[2]!.error).length, 5 + 9_000)
  assert.equal(results[3]!.result, 'y'.repeat(10_000), '带 error 键的结果即使有 result 也不修剪')
})

test('S94-32 K-3：幂等——无新候选时不追加事件；已修剪的结果不重复修剪', () => {
  const { log } = pruneChain()
  compact.pruneToolResults(log, { turnId: 'T1' })
  const n = log.events.length
  assert.deepEqual(compact.pruneToolResults(log, { turnId: 'T1' }), [])
  assert.equal(log.events.length, n, '零追加')
  log.append('model', 'toolCall', 'T1', { id: 'big2', tool: 'fs_read', args: {} })
  log.append('plugin', 'toolResult', 'T1', { id: 'big2', result: 'z'.repeat(20_000) })
  assert.equal(compact.pruneToolResults(log, { turnId: 'T1' }).length, 1, '新候选才修剪')
})

test('S94-33 K-3：对象形态结果按 JSON 文本修剪；已折叠区间（seq < 上次压缩边界）的结果不动', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T0', '旧任务')
  log.append('model', 'toolCall', 'T0', { id: 'old', tool: 'fs_read', args: {} })
  log.append('plugin', 'toolResult', 'T0', { id: 'old', result: { text: 'q'.repeat(10_000) } })
  log.append('runtime', 'turnEnd', 'T0', null, { reason: 'completed' })
  log.append('user', 'user', 'T1', '新任务')
  log.append('model', 'toolCall', 'T1', { id: 'obj', tool: 'fs_read', args: {} })
  const obj = log.append('plugin', 'toolResult', 'T1', { id: 'obj', result: { text: 'w'.repeat(10_000), n: 1 } }).seq
  compact.applyCompaction(log, { protectLastTurns: 1 })
  assert.deepEqual(compact.pruneToolResults(log, { turnId: 'T1' }).map((p) => p.seq), [obj], '折叠区间内的旧结果不动')
  const r = (log.deriveMessages().find((m) => m.role === 'toolResult')!.content as { result: unknown }).result
  assert.equal(typeof r, 'string')
  assert.ok(String(r).startsWith('{"text":"www'), '按 JSON 文本形态取头')
  assert.ok(String(r).endsWith('"n":1}'), '尾段保留 JSON 闭合')
})

test('S94-34 兼容线：无修剪叙事的链投影不变——结果原样出站', () => {
  const log = new SessionLog('S-s94')
  log.append('user', 'user', 'T1', '问')
  log.append('model', 'toolCall', 'T1', { id: 'a', tool: 'noop', args: {} })
  log.append('plugin', 'toolResult', 'T1', { id: 'a', result: 'x'.repeat(10_000) })
  assert.deepEqual(log.deriveMessages().at(-1), { role: 'toolResult', content: { id: 'a', result: 'x'.repeat(10_000) } })
})

// ==================== K-4 超窗重试 ====================

const overWindow = () => new CarM8Error('B080001', 'CAR-E-LLM-UNREACHABLE', 'provider HTTP 400：context length exceeded', undefined, true, 'context-limit-suspect')

function k4Chain(): SessionLog {
  const log = new SessionLog('S-s94')
  log.append('user', 'system', 'sys', 'You are CAR.')
  log.append('user', 'user', 'T0', '历史问题')
  log.append('model', 'assistant', 'T0', '历史回答')
  log.append('runtime', 'turnEnd', 'T0', null, { reason: 'completed' })
  log.append('user', 'user', 'T1', '当前任务')
  return log
}
const forcedCompact = (log: SessionLog) => { compact.applyCompaction(log, { protectLastTurns: 1 }); return true }

test('S94-40 K-4：疑似超窗失败 → 恢复回调压缩成功 → 重试同一步；步数不变；turnEnd 带 contextRetry:1', async () => {
  const log = k4Chain()
  let calls = 0
  let recoverCalls = 0
  const seen: number[] = []
  const r = await runTurn({
    log, turnId: 'T1', tools: tools(), preset: { mode: 'full' },
    model: async () => {
      calls++
      seen.push(log.events.length)
      if (calls === 1) throw overWindow()
      return { stopReason: 'stop', text: 'done' }
    },
    recover: () => { recoverCalls++; return forcedCompact(log) },
  })
  assert.deepEqual([r.reason, r.steps, calls, recoverCalls], ['completed', 1, 2, 1])
  assert.equal(metaOf(log, 'T1')['contextRetry'], 1)
  assert.equal(log.assertModelVisibleLogged().ok, true)
  assert.equal(seen[1]! > seen[0]!, true, '重试的请求在压缩之后（快照重新取）')
  assert.equal(log.deriveMessages(seen[1]).some((m) => m.content === '历史问题'), false, '重试请求已不含被折叠的历史（不再是活消息）')
})

test('S94-41 K-4：恢复回调返回 false（已无法缩小）→ 按现状以 error 收口，kind 仍为 context-limit-suspect；至多调用一次', async () => {
  const log = k4Chain()
  let calls = 0
  let recoverCalls = 0
  const r = await runTurn({
    log, turnId: 'T1', tools: tools(), preset: { mode: 'full' },
    model: async () => { calls++; throw overWindow() },
    recover: () => { recoverCalls++; return false },
  })
  assert.deepEqual([r.reason, r.steps, calls, recoverCalls], ['error', 1, 1, 1])
  const meta = metaOf(log, 'T1')
  assert.deepEqual([meta['kind'], meta['code'], 'contextRetry' in meta], ['context-limit-suspect', 'B080001', false])
})

test('S94-42 K-4：恢复回调自身抛错 → 不重试，原错误收口（不被回调错误顶替）', async () => {
  const log = k4Chain()
  let calls = 0
  const r = await runTurn({
    log, turnId: 'T1', tools: tools(), preset: { mode: 'full' },
    model: async () => { calls++; throw overWindow() },
    recover: () => { throw new Error('压缩摘要失败') },
  })
  assert.deepEqual([r.reason, r.steps, calls], ['error', 1, 1])
  const meta = metaOf(log, 'T1')
  assert.equal(meta['kind'], 'context-limit-suspect')
  assert.equal(String(meta['detail']).includes('摘要失败'), false)
})

test('S94-43 K-4：重试后仍超窗 → error 收口（每回合至多重试 1 次）', async () => {
  const log = k4Chain()
  let calls = 0
  let recoverCalls = 0
  const r = await runTurn({
    log, turnId: 'T1', tools: tools(), preset: { mode: 'full' },
    model: async () => { calls++; throw overWindow() },
    recover: () => { recoverCalls++; return true }, // 谎称已缩小——第二次失败后不再重试
  })
  assert.deepEqual([r.reason, calls, recoverCalls], ['error', 2, 1])
  assert.equal(metaOf(log, 'T1')['contextRetry'], 1)
})

test('S94-44 K-4：非超窗错误不触发恢复回调（既有 error 收口不变）', async () => {
  const log = k4Chain()
  let recoverCalls = 0
  const r = await runTurn({
    log, turnId: 'T1', tools: tools(), preset: { mode: 'full' },
    model: async () => { throw new CarM8Error('B080001', 'CAR-E-LLM-UNREACHABLE', 'provider HTTP 429', undefined, true, 'rate-limit') },
    recover: () => { recoverCalls++; return true },
  })
  assert.deepEqual([r.reason, recoverCalls], ['error', 0])
  assert.equal('contextRetry' in metaOf(log, 'T1'), false)
})

test('S94-45 兼容线：不传 recover 时超窗失败的收口与此前一致（无 contextRetry 键）', async () => {
  const log = k4Chain()
  const r = await runTurn({
    log, turnId: 'T1', tools: tools(), preset: { mode: 'full' },
    model: async () => { throw overWindow() },
  })
  assert.equal(r.reason, 'error')
  const meta = metaOf(log, 'T1')
  assert.deepEqual([meta['kind'], meta['retryable'], 'contextRetry' in meta, 'beforeStepFailed' in meta], ['context-limit-suspect', true, false, false])
})
