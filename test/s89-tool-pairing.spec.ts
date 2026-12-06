/**
 * s89 · 1.27.4 调用代次配对器（S-08 / 2026-12-04 内核与桌面端会话交互复核）
 *
 * 旧形态（复核复现 `cross-turn-duplicate-tool-id` + 批 B 宿主重启用例撞出）：投影 / 恢复 /
 * 结算 / 压缩四处各按「全局 id」配对——
 *  - 同 id 跨回合重号：投影只剩最后一代的结果（前一代 toolCall 无结果）；T2 未闭合且无结果时，
 *    恢复层因 T1 的旧结果跳过合成补记；结算按 id 合并，后一代无结果被前一代结果遮住；
 *  - 授权通过留痕被当成结果：批准后、出结果前崩溃的调用不补 recovered 结果、结算不标结果不明；
 *  - 自动兜底 id 只含请求内 index 与工具名——跨回合必然重号。
 *
 * 新形态：session/toolPairing 单点规则——结果归入其之前最近的同 id 调用（代次），每代次各留
 * 自己的最后一条结果；授权通过留痕不是终局记录；兜底 id 纳入回合与请求代次。
 * 兼容线：单代次链（含授权中间记录 + 最终结果 / 拒绝单条 / 纯孤儿结果）投影与 1.6-S1 逐字节
 * 一致（S37 既有用例原样）；合法跨回合结果照常配对（s50-5 既有用例原样）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLog } from '../src/session/log.ts'
import { pairToolCalls } from '../src/session/toolPairing.ts'
import { applyCompaction, planCompaction } from '../src/session/compact.ts'
import { appendSettlement } from '../src/loop/settlement.ts'
import { recoverInterrupted } from '../src/loop/recover.ts'
import { runTurn, type ModelStep } from '../src/loop/stop.ts'
import { RuntimeCore } from '../src/runtime-core/llm.ts'
import { chatStep } from '../src/runtime-core/chatStep.ts'
import type { LlmAdapter, LlmChunk } from '../src/runtime-core/types.ts'

const call = (log: SessionLog, turnId: string, id: string, tool = 'probe') => log.append('model', 'toolCall', turnId, { id, tool, args: {} })
const result = (log: SessionLog, turnId: string, id: string, payload: Record<string, unknown> = {}) =>
  log.append('plugin', 'toolResult', turnId, { id, result: 'ok', ...payload })
const passTrace = (log: SessionLog, turnId: string, id: string) =>
  log.append('runtime', 'toolResult', turnId, { id, error: 'authorization-denied', granted: true, mode: 'confirm' })
const denyTrace = (log: SessionLog, turnId: string, id: string) =>
  log.append('runtime', 'toolResult', turnId, { id, error: 'authorization-denied', granted: false, mode: 'confirm' })

function toolResultsOf(log: SessionLog): unknown[] {
  return log.deriveMessages().filter((m) => m.role === 'toolResult').map((m) => m.content)
}

function settlementOf(log: SessionLog, turnId: string): Record<string, unknown> {
  const e = log.events.find((x) => x.kind === 'system' && x.turnId === turnId && (x.payload as { type?: string }).type === 'settlement')
  assert.ok(e, `settlement ${turnId} 在链`)
  return e.payload as Record<string, unknown>
}

// ==================== 配对器纯函数 ====================

test('s89 pairToolCalls：结果归入其之前最近的同 id 调用；授权通过留痕不是终局记录；纯孤儿不归代', () => {
  const log = new SessionLog('s89-pure')
  call(log, 'T1', 'same'); passTrace(log, 'T1', 'same'); result(log, 'T1', 'same', { result: 'r1' })
  call(log, 'T2', 'same'); result(log, 'T2', 'same', { result: 'r2' })
  call(log, 'T2', 'a1'); passTrace(log, 'T2', 'a1') // 批准后出结果前崩溃
  call(log, 'T2', 'a2'); denyTrace(log, 'T2', 'a2') // 拒绝即终局
  log.append('runtime', 'toolResult', 'T0', { id: 'orphan', result: 'x' }) // 纯孤儿（同 id 无任何调用）
  const p = pairToolCalls(log.events)
  assert.equal(p.generations.length, 4)
  const [g1, g2, g3, g4] = p.generations as [typeof p.generations[0], typeof p.generations[0], typeof p.generations[0], typeof p.generations[0]]
  assert.equal(g1.results.length, 2, 'T1 代次：授权中间记录 + 最终结果')
  assert.deepEqual(g1.final!.payload, { id: 'same', result: 'r1' }, '终局记录 = 最后一条非授权通过留痕')
  assert.deepEqual(g2.final!.payload, { id: 'same', result: 'r2' }, 'T2 代次各认各的结果（不被前代 / 后代串）')
  assert.equal(g3.final, undefined, '仅有授权通过留痕 = 未配对（留痕不是结果）')
  assert.ok(g4.final, '拒绝留痕是终局记录')
  assert.equal(p.resultOwner.has(log.events.at(-1)!.seq), false, '纯孤儿结果不归代次')
})

// ==================== 投影 ====================

test('s89 投影：同 id 跨回合重号——两代结果各留各的（旧形态只剩 T2 的结果）+ N1 自洽', async () => {
  const log = new SessionLog('s89-proj')
  for (const t of ['T1', 'T2']) {
    log.append('user', 'user', t, `问 ${t}`)
    const steps: ModelStep[] = [
      { stopReason: 'toolUse', toolCalls: [{ id: 'same', tool: 'echo', args: { v: t } }] },
      { stopReason: 'stop' },
    ]
    await runTurn({
      log, turnId: t,
      model: async () => steps.shift()!,
      tools: new Map([['echo', { declaredSideEffect: 'readonly', run: async (a) => `res-${String(a.v)}` }]]),
    })
  }
  assert.deepEqual(toolResultsOf(log), [{ id: 'same', result: 'res-T1' }, { id: 'same', result: 'res-T2' }], '每代次投影自己的结果（前一代不被吞）')
  assert.equal(log.assertModelVisibleLogged().ok, true, 'N1：全部快照与日志前缀投影逐字节一致')
})

test('s89 投影兼容线：单代次内 last-wins（留痕让位最终结果；代次结束后迟到同 id 结果仍归该代次）', () => {
  const log = new SessionLog('s89-compat')
  call(log, 'T1', 'c1'); passTrace(log, 'T1', 'c1'); result(log, 'T1', 'c1', { result: 'first' }); result(log, 'T1', 'c1', { result: 'late' })
  call(log, 'T1', 'c2'); denyTrace(log, 'T1', 'c2')
  assert.deepEqual(toolResultsOf(log), [
    { id: 'c1', result: 'late' },
    { id: 'c2', error: 'authorization-denied', granted: false, mode: 'confirm' },
  ], '单代次：只投影该代次最后一条结果；拒绝单条原样保留')
})

// ==================== 恢复 ====================

test('s89 恢复：同 id 跨回合重号——前一代的旧结果不再让后一代「看上去已配对」', () => {
  const log = new SessionLog('s89-recover-dup')
  log.append('user', 'user', 'T1', '一'); call(log, 'T1', 'same'); result(log, 'T1', 'same'); log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '二'); call(log, 'T2', 'same') // 崩溃：T2 未闭合、无结果
  const report = recoverInterrupted(log)
  assert.equal(report.pairedCalls, 1, 'T2 的调用补 recovered 结果（旧形态：T1 的旧结果遮住 → 0）')
  const synthetic = log.events.filter((e) => e.kind === 'toolResult' && e.turnId === 'T2')
  assert.equal(synthetic.length, 1)
  assert.equal((synthetic[0]!.payload as Record<string, unknown>).recovered, true)
  assert.equal(report.turnsClosed, 1)
})

test('s89 恢复 + 结算：授权通过留痕不是结果——批准后出结果前崩溃的调用补 recovered 结果并标结果不明', () => {
  const log = new SessionLog('s89-recover-trace')
  log.append('user', 'user', 'T1', '一')
  call(log, 'T1', 'a1'); passTrace(log, 'T1', 'a1') // 批准后、执行结果前进程消失
  call(log, 'T1', 'a2'); denyTrace(log, 'T1', 'a2') // 拒绝即终局——不得补记
  const report = recoverInterrupted(log)
  assert.equal(report.pairedCalls, 1, '仅 a1 补 recovered 结果（旧形态：留痕被当成结果 → 0）')
  const a1 = log.events.filter((e) => e.kind === 'toolResult' && (e.payload as { id: string }).id === 'a1')
  assert.equal(a1.length, 2, 'a1：留痕 + 合成结果')
  assert.equal((a1[1]!.payload as Record<string, unknown>).recovered, true)
  const s = settlementOf(log, 'T1')
  assert.deepEqual(s['dispatchedToolUseIds'], ['a1', 'a2'], '两本账齐（合成结果同样是账面配对）')
  assert.equal((s['tool'] as Record<string, unknown>).hasUnknownOutcomes, true, '结算标结果不明（旧形态：false）')
  assert.deepEqual((s['tool'] as Record<string, unknown>).unknownToolUseIds, ['a1'])
})

// ==================== 结算 ====================

test('s89 结算：同 id 回合内多代次各自记账——后一代无结果不被前一代结果遮住', () => {
  const log = new SessionLog('s89-settle')
  log.append('user', 'user', 'T1', '一')
  call(log, 'T1', 'x'); result(log, 'T1', 'x'); call(log, 'T1', 'x') // 第二代无结果（如结果落链失败）
  appendSettlement(log, 'T1', { reason: 'error' })
  const s = settlementOf(log, 'T1')
  assert.deepEqual(s['declaredToolUseIds'], ['x', 'x'])
  assert.deepEqual(s['dispatchedToolUseIds'], ['x'], '仅第一代有终局记录（旧形态按 id 合并——账面看不出缺）')
  assert.equal((s['tool'] as Record<string, unknown>).hasUnknownOutcomes, true)
  assert.deepEqual((s['tool'] as Record<string, unknown>).unknownToolUseIds, ['x'])
})

test('s89 结算：合法跨回合结果（结果落在后一回合）照常配对——不误标结果不明', () => {
  const log = new SessionLog('s89-settle-cross')
  log.append('user', 'user', 'T1', '一'); call(log, 'T1', 'X3')
  log.append('user', 'user', 'T2', '二'); result(log, 'T2', 'X3', { result: 'res-3' })
  appendSettlement(log, 'T1', { reason: 'completed' })
  const s = settlementOf(log, 'T1')
  assert.deepEqual(s['dispatchedToolUseIds'], ['X3'])
  assert.equal((s['tool'] as Record<string, unknown>).hasUnknownOutcomes, false)
})

// ==================== 压缩 ====================

/** system + T1（工具对完整）+ T2/T3 过场 + T4（带工具）+ T5 过场——protectLastTurns=2 保护 T4/T5 */
function fiveTurnChain(t1Tool: 'complete' | 'none', t4Tool: 'complete' | 'none'): SessionLog {
  const log = new SessionLog('s89-compact')
  log.append('runtime', 'system', 'system', '会话级提示')
  log.append('user', 'user', 'T1', '一')
  if (t1Tool === 'complete') { call(log, 'T1', 'same'); result(log, 'T1', 'same', { result: 'r1' }) }
  log.append('model', 'assistant', 'T1', '答一'); log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '二'); log.append('model', 'assistant', 'T2', '答二'); log.append('runtime', 'turnEnd', 'T2', null, { reason: 'completed' })
  log.append('user', 'user', 'T3', '三'); log.append('model', 'assistant', 'T3', '答三'); log.append('runtime', 'turnEnd', 'T3', null, { reason: 'completed' })
  const t4User = log.append('user', 'user', 'T4', '四')
  if (t4Tool === 'complete') { call(log, 'T4', 'same'); result(log, 'T4', 'same', { result: 'r2' }) }
  log.append('model', 'assistant', 'T4', '答四'); log.append('runtime', 'turnEnd', 'T4', null, { reason: 'completed' })
  log.append('user', 'user', 'T5', '五'); log.append('model', 'assistant', 'T5', '答五'); log.append('runtime', 'turnEnd', 'T5', null, { reason: 'completed' })
  return Object.assign(log, { t4UserSeq: t4User.seq })
}

test('s89 压缩：前一代完整在折叠区间 + 保护段内新一代完整 → 不误触发回退（旧形态按 id 认前一代调用而回退）', () => {
  const log = fiveTurnChain('complete', 'complete')
  const plan = planCompaction(log as SessionLog, 2)
  assert.equal(plan.compactedUpTo, (log as unknown as { t4UserSeq: number }).t4UserSeq, '边界成立在 T4 起点——T1 的完整工具对可整体折叠')
  applyCompaction(log as SessionLog, { protectLastTurns: 2 })
  const msgs = log.deriveMessages()
  assert.deepEqual(msgs.filter((m) => m.role === 'toolResult').map((m) => m.content), [{ id: 'same', result: 'r2' }], '保护段只剩 T4 一代的结果')
  assert.ok(msgs.some((m) => m.role === 'system' && String(m.content).includes('[会话压缩摘要]')))
})

test('s89 压缩：同 id 后一代调用在区间、结果在保护段 → 边界回退到后一代调用（前一代完整对不被牵连）', () => {
  const log = new SessionLog('s89-compact-back')
  log.append('runtime', 'system', 'system', '会话级提示')
  log.append('user', 'user', 'T1', '一'); call(log, 'T1', 'same'); result(log, 'T1', 'same', { result: 'r1' })
  log.append('runtime', 'turnEnd', 'T1', null, { reason: 'completed' })
  log.append('user', 'user', 'T2', '二'); log.append('runtime', 'turnEnd', 'T2', null, { reason: 'completed' })
  log.append('user', 'user', 'T3', '三')
  const t3Call = call(log, 'T3', 'same') // 结果落在保护段 T4（合法跨回合结果）
  log.append('user', 'user', 'T4', '四'); result(log, 'T4', 'same', { result: 'r2' })
  log.append('runtime', 'turnEnd', 'T4', null, { reason: 'completed' })
  log.append('user', 'user', 'T5', '五'); log.append('runtime', 'turnEnd', 'T5', null, { reason: 'completed' })
  const plan = planCompaction(log, 2)
  assert.equal(plan.compactedUpTo, t3Call.seq, '回退到结果真正所属的那一代调用')
  const summary = plan.events.filter((e) => e.kind === 'toolCall').map((e) => e.turnId)
  assert.deepEqual(summary, ['T1'], 'T1 的完整工具对留在折叠区间（被前一代结果「认领」的误判不发生）')
})

// ==================== 兜底 id ====================

/** 脚本回放型 fakeAdapter：按脚本回放 chunk 序列（工具调用不带 id——走内核兜底）。不克隆请求体
 *  （ToolDefinition 含函数——structuredClone 抛 DataCloneError） */
function idLessAdapter(script: LlmChunk[][]): LlmAdapter {
  let i = 0
  return {
    id: 'fake-idless',
    chat() {
      const chunks = script[Math.min(i++, script.length - 1)]!
      return (async function* () { for (const c of chunks) yield c })()
    },
  }
}
const idLessToolUse: LlmChunk[] = [{ toolCallDelta: { index: 0, name: 'probe', argumentsDelta: '{}' } }, { finishReason: 'toolUse' }]
const idLessLength: LlmChunk[] = [
  { toolCallDelta: { index: 0, name: 'probe', argumentsDelta: '{}' } },
  { toolCallDelta: { index: 1, name: 'probe', argumentsDelta: '{}' } },
  { finishReason: 'length' },
]
const stopChunk: LlmChunk[] = [{ delta: 'done' }, { finishReason: 'stop' }]

test('s89 兜底 id：provider 不给 id 时跨回合 / 同回合多次请求互不重号，且含回合与请求代次', async () => {
  const log = new SessionLog('s89-fallback')
  const core = new RuntimeCore()
  core.registry.register(idLessAdapter([idLessToolUse, idLessToolUse, stopChunk, idLessToolUse, stopChunk]))
  const probe = { declaredSideEffect: 'readonly' as const, name: 'probe', run: async () => 'ok' }
  log.append('user', 'user', 'T1', '一') // T1：两步工具调用（同回合两次请求）
  await runTurn({ log, turnId: 'T1', model: () => chatStep({ core, log, turnId: 'T1', model: 'm', tools: [probe] }), tools: new Map([['probe', probe]]) })
  log.append('user', 'user', 'T2', '二') // T2：一次
  await runTurn({ log, turnId: 'T2', model: () => chatStep({ core, log, turnId: 'T2', model: 'm', tools: [probe] }), tools: new Map([['probe', probe]]) })
  const ids = log.events.filter((e) => e.kind === 'toolCall').map((e) => (e.payload as { id: string }).id)
  assert.equal(ids.length, 3)
  assert.equal(new Set(ids).size, 3, '兜底 id 全链唯一（旧形态 tc-0-probe 三次重号）')
  assert.ok(ids[0]!.startsWith('tc-T1-') && ids[1]!.startsWith('tc-T1-') && ids[2]!.startsWith('tc-T2-'), '含回合代次')
  assert.notEqual(ids[0], ids[1], '同回合两次请求的兜底 id 不同（含请求代次）')
  assert.equal(log.assertModelVisibleLogged().ok, true)
})

test('s89 兜底 id：length 重试路径同一响应的同名无 id 调用也各自成代（含 index）', async () => {
  const log = new SessionLog('s89-fallback-length')
  const core = new RuntimeCore()
  core.registry.register(idLessAdapter([idLessLength, stopChunk]))
  const probe = { declaredSideEffect: 'readonly' as const, name: 'probe', run: async () => 'ok' }
  await runTurn({
    log,
    turnId: 'T1',
    model: () => chatStep({ core, log, turnId: 'T1', model: 'm', tools: [probe] }),
    tools: new Map([['probe', probe]]),
    preset: { maxTokensRetryReadOnly: true },
  })
  const calls = log.events.filter((e) => e.kind === 'toolCall')
  const ids = calls.map((e) => (e.payload as { id: string }).id)
  assert.equal(calls.length, 2, 'length 重试落两条截断调用')
  assert.equal(new Set(ids).size, 2, `同名无 id 调用不得重号：${ids.join(',')}`)
  assert.match(ids[0]!, /-0-probe$/)
  assert.match(ids[1]!, /-1-probe$/)
  const resultIds = log.events.filter((e) => e.kind === 'toolResult').map((e) => (e.payload as { id: string }).id)
  assert.deepEqual(resultIds, ids, '补错结果仍按各自代次成对')
})
