/**
 * 1.30 候选 · 前序摘要合并 K-5（S95；《桌面端连续执行与可读进度-详细设计-2026-12-18》§13.13，2026-12-19 用户裁决 N3 立项）
 *
 * 目标：任一时刻上下文里至多一份摘要；新摘要由「当时活着的前序摘要 + 本次折叠区间」生成并取代它们。
 *  1. applyCompaction 选项 mergePriorSummaries——开启时内核按与投影同一判据算出活着的前序摘要，交给
 *     summarize(events, prior)；缺省确定性摘要器同形（前序原文在前 + 本次事实在后，合计封顶 8000 字符）
 *  2. compact 载荷尾键 supersedes: number[] = 被取代的前序摘要的 seq
 *  3. 投影：收集前序摘要时跳过已被取代的；取代它的那条摘要不在快照范围内时（atSeq 更早）旧摘要照常可见
 *  4. 校验：supersedes 不是数字数组 / 指向不存在或非 compact 的 seq / 指向自身之后的 compact → CAR-E-COMPACT-PAYLOAD
 *  5. 出面：liveSummaries(log)——当前活着的摘要（带 seq 与模式），seam 53 → 54
 *
 * 兼容线：不传 mergePriorSummaries 时 compact 载荷键集、摘要器实参个数、投影与 1.29 逐字节一致；
 * 旧链（无 supersedes 键）投影不变（s94 全量守卫）。第一次带合并的压缩会把 1.29 形态的多份前序摘要并成一份。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLog, type SessionEvent } from '../src/session/log.ts'
import * as compact from '../src/session/compact.ts'

const usagePayload = (n: number) => ({ model: 'm', adapterId: 'openai-compat', input: 1000 + n, output: 10, cacheRead: 0, cacheCreation: 0, providerRaw: {} })

/** 一步：usage（响应起点）→ assistant（本文件不涉及按步边界的细节，形态从简） */
function step(log: SessionLog, turnId: string): void {
  const n = log.events.filter((e) => e.turnId === turnId && e.kind === 'usage').length + 1
  log.append('runtime', 'usage', turnId, usagePayload(n))
  log.append('model', 'assistant', turnId, `文本 ${turnId}-${n}`)
}
const steps = (log: SessionLog, turnId: string, count: number): void => { for (let i = 0; i < count; i++) step(log, turnId) }

/** 已闭合回合：user + 1 步 + turnEnd */
function closedTurn(log: SessionLog, turnId: string, text = `问${turnId}`): void {
  log.append('user', 'user', turnId, text)
  step(log, turnId)
  log.append('runtime', 'turnEnd', turnId, null, { reason: 'completed' })
}

type Summarize = (events: readonly SessionEvent[], prior: readonly compact.LiveSummary[]) => string
const IT = (turnId: string): compact.InTurnCompaction => ({ turnId, protectLastSteps: 8 })

/**
 * 压缩链的底座：首个 system + 两个已闭合回合 →（可选）常规压缩 → 活动回合 T3。
 * 常规压缩（protectLastTurns 1）折叠 T1；T3 首轮 10 步后可做回合内压缩，其后每 4 步可再压一次。
 */
function chain(opts: { regular?: { summarize?: Summarize }; inTurns?: number; inTurnSummarize?: Summarize } = {}): { log: SessionLog; regular?: SessionEvent; inTurn: SessionEvent[] } {
  const log = new SessionLog('S-s95')
  log.append('user', 'system', 'sys', 'You are CAR.')
  closedTurn(log, 'T1')
  closedTurn(log, 'T2')
  log.append('user', 'user', 'T3', '当前任务')
  const regular = opts.regular ? compact.applyCompaction(log, { protectLastTurns: 1, summarize: opts.regular.summarize }) : undefined
  const inTurn: SessionEvent[] = []
  for (let k = 0; k < (opts.inTurns ?? 0); k++) {
    for (let i = 0; i < (k === 0 ? 10 : 4); i++) step(log, 'T3')
    inTurn.push(compact.applyCompaction(log, { inTurn: IT('T3'), summarize: opts.inTurnSummarize }))
  }
  return { log, regular, inTurn }
}

/** 投影里出站的 system 摘要（压缩之后首个 system 事件已折叠，system 消息 = 摘要 + 常驻注入——本文件链上无注入） */
const summaryTexts = (log: SessionLog, opts?: { activeTurnId?: string }): string[] =>
  log.deriveMessages(undefined, opts).filter((m) => m.role === 'system').map((m) => String(m.content))
const summaryOf = (e: SessionEvent): string => (e.payload as { summary: string }).summary
const seqOf = (e: SessionEvent): number => e.seq
const live = (log: SessionLog): Array<{ seq: number; mode?: 'in-turn'; summary: string }> => compact.liveSummaries(log)

// ==================== 5. 出面：liveSummaries ====================

test('S95-1 K-5：liveSummaries = 当前活着的摘要（投影出站序，带 seq 与模式）——与投影同一判据；无压缩 = 空；常规重置、回合内逐条', () => {
  const log = new SessionLog('S-s95')
  log.append('user', 'system', 'sys', 'You are CAR.')
  closedTurn(log, 'T1')
  assert.deepEqual(live(log), [], '无压缩 = 空')
  closedTurn(log, 'T2')
  log.append('user', 'user', 'T3', '当前任务')
  const regular = compact.applyCompaction(log, { protectLastTurns: 1 })
  assert.deepEqual(live(log), [{ seq: seqOf(regular), summary: summaryOf(regular) }], '只有常规压缩 = 它自己（常规摘要不带 mode 键）')
  assert.deepEqual(live(log).map((s) => s.summary), summaryTexts(log), '活着的摘要 = 投影出站的 system 摘要（同一判据）')
  steps(log, 'T3', 10)
  const i1 = compact.applyCompaction(log, { inTurn: IT('T3') })
  steps(log, 'T3', 4)
  const i2 = compact.applyCompaction(log, { inTurn: IT('T3') })
  assert.deepEqual(live(log), [
    { seq: seqOf(regular), summary: summaryOf(regular) },
    { seq: seqOf(i1), mode: 'in-turn', summary: summaryOf(i1) },
    { seq: seqOf(i2), mode: 'in-turn', summary: summaryOf(i2) },
  ], '1.29 形态：常规 + 其后的回合内摘要逐条都活着')
  assert.deepEqual(live(log).map((s) => s.summary), summaryTexts(log, { activeTurnId: 'T3' }))
  // 常规压缩重置：T3 闭合、新回合 T4 的回合开始前压缩 → 只剩这一份
  log.append('runtime', 'turnEnd', 'T3', null, { reason: 'completed' })
  log.append('user', 'user', 'T4', '新任务')
  const regular2 = compact.applyCompaction(log, { protectLastTurns: 1 })
  assert.deepEqual(live(log), [{ seq: seqOf(regular2), summary: summaryOf(regular2) }], '常规压缩之后只出它自己那一份')
  assert.deepEqual(summaryTexts(log), [summaryOf(regular2)])
})

// ==================== 1 + 2 + 3：合并、取代标记、投影取代 ====================

test('S95-2 K-5：开启合并的回合内压缩——摘要器拿到活着的前序摘要（逐字一致），compact 载荷 supersedes 列全其 seq；投影恰一份摘要', () => {
  const { log, regular, inTurn } = chain({ regular: {}, inTurns: 2 })
  const expected = live(log)
  assert.equal(expected.length, 3, '前提：1.29 形态下三份摘要都活着')
  steps(log, 'T3', 4)
  const seen: unknown[] = []
  const merged = compact.applyCompaction(log, {
    inTurn: IT('T3'), mergePriorSummaries: true,
    summarize: (_events, prior) => { seen.push(prior); return '合并后的检查点摘要' },
  })
  assert.deepEqual(seen[0], expected, '摘要器拿到的 prior 与 liveSummaries 逐字一致（seq / 模式 / 原文）——旧链无需迁移，现存的前序摘要一次并成一份')
  assert.deepEqual((merged.payload as { supersedes: number[] }).supersedes, expected.map((s) => s.seq), 'supersedes = 被取代的前序摘要 seq（链序）')
  const texts = summaryTexts(log, { activeTurnId: 'T3' })
  assert.equal(texts.length, 1, '上下文里恰一份摘要')
  assert.equal(texts[0]!.startsWith('[回合内压缩摘要] 回合 T3 '), true, '注入摘要器的产物仍加回合内头')
  assert.equal(texts[0]!.endsWith('\n合并后的检查点摘要'), true)
  for (const s of expected) assert.equal(log.deriveMessages().some((m) => String(m.content).includes(s.summary)), false, `被取代的摘要 seq=${s.seq} 不再出现在任何投影消息里`)
  assert.deepEqual(live(log).map((s) => s.seq), [seqOf(merged)])
  assert.equal(log.verifyChain(), null)
})

test('S95-3 K-5：快照自洽——合并之前的请求快照仍见旧摘要（取代它的那条不在前缀内）；N1 逐快照一致', () => {
  const { log } = chain({ regular: {}, inTurns: 1 })
  const before = summaryTexts(log, { activeTurnId: 'T3' })
  assert.equal(before.length, 2)
  const snap = log.snapshotModelRequest({ activeTurnId: 'T3' })
  steps(log, 'T3', 4)
  compact.applyCompaction(log, { inTurn: IT('T3'), mergePriorSummaries: true })
  assert.equal(JSON.stringify(log.deriveMessages(snap.atSeq, { activeTurnId: 'T3' })), JSON.stringify(snap.request), '合并之前的前缀投影 = 合并前快照（两份旧摘要照常可见）')
  assert.deepEqual(summaryTexts(log, { activeTurnId: 'T3' }).length, 1, '合并之后的前缀 = 恰一份')
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
})

test('S95-4 K-5：常规压缩也开合并——取代之前的检查点摘要（不开合并的既有行为 = 整份丢掉）', () => {
  const build = (merge: boolean) => {
    const { log, regular, inTurn } = chain({ regular: {}, inTurns: 1 })
    log.append('runtime', 'turnEnd', 'T3', null, { reason: 'completed' })
    log.append('user', 'user', 'T4', '新任务')
    const argCounts: number[] = []
    const priors: unknown[] = []
    const r2 = compact.applyCompaction(log, {
      protectLastTurns: 1, ...(merge ? { mergePriorSummaries: true } : {}),
      summarize: (...rest: unknown[]) => { argCounts.push(rest.length); priors.push(rest[1]); return '常规合并摘要' },
    })
    return { log, regular: regular!, inTurn: inTurn[0]!, r2, argCounts, priors }
  }
  const off = build(false)
  assert.deepEqual([off.argCounts, off.priors[0], summaryTexts(off.log)], [[1], undefined, ['常规合并摘要']], '不开合并（既有行为）：摘要器只收到折叠区间一个实参；检查点摘要整份丢掉')
  const on = build(true)
  assert.deepEqual(on.priors[0], [{ seq: seqOf(on.regular), summary: summaryOf(on.regular) }, { seq: seqOf(on.inTurn), mode: 'in-turn', summary: summaryOf(on.inTurn) }], '常规压缩的摘要器同样拿到活着的前序摘要')
  assert.deepEqual((on.r2.payload as { supersedes: number[] }).supersedes, [seqOf(on.regular), seqOf(on.inTurn)])
  assert.deepEqual(summaryTexts(on.log), ['常规合并摘要'], '常规摘要生效：投影只有它自己')
  assert.deepEqual(live(on.log).map((s) => s.seq), [seqOf(on.r2)])
})

test('S95-5 K-5：常规与回合内交替四次（全部开合并）——每一步上下文里恰一份摘要；每条 supersedes 指向前一份', () => {
  const log = new SessionLog('S-s95')
  log.append('user', 'system', 'sys', 'You are CAR.')
  closedTurn(log, 'T1')
  closedTurn(log, 'T2')
  const made: SessionEvent[] = []
  const liveCounts: number[] = []
  const record = (ev: SessionEvent, opts: { activeTurnId: string }): void => {
    made.push(ev)
    liveCounts.push(live(log).length)
    assert.deepEqual(summaryTexts(log, opts), [summaryOf(ev)], `第 ${made.length} 次压缩后投影恰一份`)
  }
  record(compact.applyCompaction(log, { protectLastTurns: 1, mergePriorSummaries: true }), { activeTurnId: 'T3' }) // 生效摘要与活跃回合无关——T3 尚无事件
  log.append('user', 'user', 'T3', '任务三')
  steps(log, 'T3', 10)
  record(compact.applyCompaction(log, { inTurn: IT('T3'), mergePriorSummaries: true }), { activeTurnId: 'T3' })
  steps(log, 'T3', 4)
  record(compact.applyCompaction(log, { inTurn: IT('T3'), mergePriorSummaries: true }), { activeTurnId: 'T3' })
  log.append('runtime', 'turnEnd', 'T3', null, { reason: 'completed' })
  closedTurn(log, 'T4')
  log.append('user', 'user', 'T5', '任务五')
  record(compact.applyCompaction(log, { protectLastTurns: 1, mergePriorSummaries: true }), { activeTurnId: 'T5' })
  steps(log, 'T5', 10)
  record(compact.applyCompaction(log, { inTurn: IT('T5'), mergePriorSummaries: true }), { activeTurnId: 'T5' })
  assert.deepEqual(liveCounts, [1, 1, 1, 1, 1])
  assert.deepEqual((made[0]!.payload as { supersedes: number[] }).supersedes, [], '首份没有前序')
  for (let k = 1; k < made.length; k++) assert.deepEqual((made[k]!.payload as { supersedes: number[] }).supersedes, [seqOf(made[k - 1]!)], `第 ${k + 1} 次压缩取代前一份`)
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
})

test('S95-10 K-5：合并之后跟一次不开合并的回合内压缩（混用形态）——合并产物仍活着并顺延；取代只对被列出的摘要生效', () => {
  const { log, regular, inTurn } = chain({ regular: {}, inTurns: 1 })
  steps(log, 'T3', 4)
  const merged = compact.applyCompaction(log, { inTurn: IT('T3'), mergePriorSummaries: true })
  assert.deepEqual((merged.payload as { supersedes: number[] }).supersedes, [seqOf(regular!), seqOf(inTurn[0]!)])
  assert.deepEqual(summaryTexts(log, { activeTurnId: 'T3' }), [summaryOf(merged)])
  steps(log, 'T3', 4)
  const plain = compact.applyCompaction(log, { inTurn: IT('T3') })
  assert.equal('supersedes' in (plain.payload as object), false, '不开合并 = 无 supersedes 键')
  assert.deepEqual(summaryTexts(log, { activeTurnId: 'T3' }), [summaryOf(merged), summaryOf(plain)], '合并产物原文顺延 + 新摘要')
  assert.deepEqual(live(log).map((s) => s.seq), [seqOf(merged), seqOf(plain)])
})

test('S95-12 K-5：首次压缩没有前序——supersedes 为空数组；摘要器拿到空 prior；缺省摘要无合并头（与不开合并逐字节相同）', () => {
  const build = (merge: boolean) => {
    const log = new SessionLog('S-s95')
    log.append('user', 'system', 'sys', 'You are CAR.')
    closedTurn(log, 'T1')
    closedTurn(log, 'T2')
    log.append('user', 'user', 'T3', '当前任务')
    const argCounts: number[] = []
    const priors: unknown[] = []
    const ev = compact.applyCompaction(log, { inTurn: IT('T3'), ...(merge ? { mergePriorSummaries: true } : {}), summarize: (...rest: unknown[]) => { argCounts.push(rest.length); priors.push(rest[1]); return '首份摘要' } })
    return { log, ev, argCounts, priors }
  }
  const off = build(false)
  assert.deepEqual([off.argCounts, 'supersedes' in (off.ev.payload as object)], [[1], false])
  const on = build(true)
  assert.deepEqual([on.argCounts, on.priors[0], (on.ev.payload as { supersedes: number[] }).supersedes], [[2], [], []], '开启合并：摘要器恒收到两个实参（prior 为空数组）')
  assert.deepEqual(summaryTexts(on.log, { activeTurnId: 'T3' }), [summaryOf(on.ev)])
  // 缺省确定性摘要器：无前序 = 无合并头，与不开合并的那份逐字节相同
  const plainA = chain({ inTurns: 1 })
  const plainB = compact.applyCompaction(
    (() => { const log = new SessionLog('S-s95'); log.append('user', 'system', 'sys', 'You are CAR.'); closedTurn(log, 'T1'); closedTurn(log, 'T2'); log.append('user', 'user', 'T3', '当前任务'); steps(log, 'T3', 10); return log })(),
    { inTurn: IT('T3'), mergePriorSummaries: true },
  )
  assert.equal(summaryOf(plainB), summaryOf(plainA.inTurn[0]!))
})

test('S95-13 K-5：常规压缩重置前序——「回合内 → 常规 → 回合内」三段链：常规之前的回合内摘要不再顺延（1.29 判据收进单点后不变）；合并时 prior 也只有那一份常规摘要', () => {
  const build = (merge: boolean) => {
    const { log, inTurn } = chain({ inTurns: 1 })
    log.append('runtime', 'turnEnd', 'T3', null, { reason: 'completed' })
    log.append('user', 'user', 'T4', '新任务')
    const m = merge ? { mergePriorSummaries: true } : {}
    const regular = compact.applyCompaction(log, { protectLastTurns: 1, ...m })
    steps(log, 'T4', 10)
    const i2 = compact.applyCompaction(log, { inTurn: IT('T4'), ...m })
    return { log, i1: inTurn[0]!, regular, i2 }
  }
  const off = build(false)
  assert.deepEqual(summaryTexts(off.log, { activeTurnId: 'T4' }), [summaryOf(off.regular), summaryOf(off.i2)], '不开合并：常规压缩之后的回合内压缩只顺延那一份常规摘要')
  assert.equal(summaryTexts(off.log).includes(summaryOf(off.i1)), false, '常规之前的回合内摘要已被常规压缩清掉，不重新出现')
  assert.deepEqual(live(off.log).map((s) => s.seq), [seqOf(off.regular), seqOf(off.i2)])
  // 合并形态：常规压缩取代它之前的回合内摘要；其后的回合内合并拿到的 prior 只有常规那一份
  const on = build(true)
  assert.deepEqual((on.regular.payload as { supersedes: number[] }).supersedes, [seqOf(on.i1)])
  assert.deepEqual((on.i2.payload as { supersedes: number[] }).supersedes, [seqOf(on.regular)], 'prior 只有常规那一份')
  assert.deepEqual(summaryTexts(on.log, { activeTurnId: 'T4' }), [summaryOf(on.i2)])
  assert.deepEqual(live(on.log).map((s) => s.seq), [seqOf(on.i2)])
})

// ==================== 缺省确定性摘要器的合并形态与封顶 ====================

test('S95-6 K-5：缺省确定性摘要器的合并形态——合并头（份数 + seq）+ 前序摘要原文在前（链序）+ 本次折叠的摘要在后（与不开合并的那份逐字节相同）；折叠加法不变；可嵌套', () => {
  const build = (merge: boolean) => {
    const { log, regular, inTurn } = chain({ regular: {}, inTurns: 1 })
    steps(log, 'T3', 4)
    const ev = compact.applyCompaction(log, { inTurn: IT('T3'), ...(merge ? { mergePriorSummaries: true } : {}) })
    return { log, regular: regular!, prior: inTurn[0]!, ev }
  }
  const off = build(false)
  const on = build(true)
  const merged = on.ev.payload as { summary: string; supersedes: number[] }
  const lead = `[合并摘要] 以下 2 份为此前留下的摘要（seq ${seqOf(on.regular)}、${seqOf(on.prior)}），原文保留；其后是本次折叠区间的事实概要。\n\n${summaryOf(on.regular)}\n\n${summaryOf(on.prior)}\n\n`
  assert.equal(merged.summary, lead + summaryOf(off.ev), '合并头 + 前序原文（链序）+ 本次折叠的摘要（与不开合并的那份逐字节相同）')
  assert.equal(merged.summary.includes('已截断'), false)
  assert.deepEqual(merged.supersedes, [seqOf(on.regular), seqOf(on.prior)])
  const foldFacts = (p: Record<string, unknown>) => { const { summary: _s, supersedes: _p, ...rest } = p; return rest }
  assert.deepEqual(foldFacts(merged), foldFacts(off.ev.payload as Record<string, unknown>), '合并不改折叠区间事实（compactedUpTo / compactedTurns / compactedEvents / 回合内尾键）')
  // 嵌套：合并产物自身再被合并——上一份合并摘要原文在内
  steps(on.log, 'T3', 4)
  const again = compact.applyCompaction(on.log, { inTurn: IT('T3'), mergePriorSummaries: true }).payload as { summary: string; supersedes: number[] }
  assert.deepEqual(again.supersedes, [seqOf(on.ev)])
  assert.equal(again.summary.startsWith(`[合并摘要] 以下 1 份为此前留下的摘要（seq ${seqOf(on.ev)}），原文保留；其后是本次折叠区间的事实概要。\n\n${merged.summary}\n\n`), true)
  assert.deepEqual(summaryTexts(on.log, { activeTurnId: 'T3' }).length, 1)
})

test('S95-7 K-5：封顶 8000 字符——超出时截本次事实部分并注明，前序摘要不截；前序合计已超上限 = 事实部分为空', () => {
  // 情形 B：一份 4000 字符的前序 + 很长的事实（60 个长用户消息的回合被折叠）→ 合计恰 8000、带截断注记、前序完整
  const long = chain({ regular: { summarize: () => 'A'.repeat(4000) } })
  for (let i = 3; i <= 60; i++) closedTurn(long.log, `L${i}`, `问${i}` + '长'.repeat(150))
  {
    const { log } = long
    log.append('user', 'user', 'T3', '当前任务') // 保护段 = 最近 1 回合
    const ev = compact.applyCompaction(log, { protectLastTurns: 1, mergePriorSummaries: true })
    const text = summaryOf(ev)
    assert.deepEqual((ev.payload as { supersedes: number[] }).supersedes, [seqOf(long.regular!)])
    assert.equal(text.length, 8000, '合计恰为上限')
    const note = '…[本次折叠区间的事实概要已截断：合并后超出 8000 字符]'
    assert.equal(text.endsWith(note), true, '截断注记在末尾')
    const lead = `[合并摘要] 以下 1 份为此前留下的摘要（seq ${seqOf(long.regular!)}），原文保留；其后是本次折叠区间的事实概要。\n\n${'A'.repeat(4000)}\n\n`
    assert.equal(text.startsWith(lead + '[会话压缩摘要] 折叠事件 '), true, '前序 4000 字符完整在前，其后是本次事实的开头')
    assert.equal(text.length - lead.length - note.length, 8000 - lead.length - note.length, '事实部分占满剩余预算')
  }
  // 情形 C：前序合计已超上限（常规 4000 + 回合内 4000）→ 事实部分为空，只剩合并头 + 前序 + 注记
  const two = chain({ regular: { summarize: () => 'A'.repeat(4000) }, inTurns: 1, inTurnSummarize: () => 'B'.repeat(4000) })
  steps(two.log, 'T3', 4)
  const ev = compact.applyCompaction(two.log, { inTurn: IT('T3'), mergePriorSummaries: true })
  const text = summaryOf(ev)
  const lead = `[合并摘要] 以下 2 份为此前留下的摘要（seq ${seqOf(two.regular!)}、${seqOf(two.inTurn[0]!)}），原文保留；其后是本次折叠区间的事实概要。\n\n${'A'.repeat(4000)}\n\n${summaryOf(two.inTurn[0]!)}\n\n`
  assert.equal(text, `${lead}…[本次折叠区间的事实概要已截断：合并后超出 8000 字符]`, '前序不截（不丢信息优先）；没有预算留给事实部分')
  assert.deepEqual(summaryTexts(two.log, { activeTurnId: 'T3' }).length, 1)
})

// ==================== 4. 校验 fail-visible ====================

test('S95-8 K-5：supersedes 校验 fail-visible——不是数字数组 / 指向不存在的 seq / 指向非 compact 事件 / 指向自身之后的 compact → CAR-E-COMPACT-PAYLOAD；合法链照常', () => {
  const base = () => {
    const { log, regular, inTurn } = chain({ regular: {}, inTurns: 1 })
    return { log, regular: regular!, inTurn: inTurn[0]! }
  }
  const inTurnPayload = (log: SessionLog, supersedes: unknown): Record<string, unknown> => ({
    summary: '手工摘要', compactedUpTo: log.events.length, compactedTurns: 0, compactedEvents: 0,
    mode: 'in-turn', turnId: 'T3', compactedSteps: 0, keptInputs: [], supersedes,
  })
  const bad: Array<[string, (c: ReturnType<typeof base>) => unknown]> = [
    ['字符串', () => 'x'],
    ['非整数', () => [1.5]],
    ['数字字符串', () => ['1']],
    ['不存在的 seq', () => [99999]],
    ['非 compact 事件（活动回合的一步）', (c) => [c.log.events.find((e) => e.kind === 'usage' && e.turnId === 'T3')!.seq]],
    ['前一 compact 的 seq 之外的负数', () => [-1]],
    ['非数组也不可迭代（数字）', () => 5],
    ['null', () => null],
    ['普通对象（无迭代器）', () => ({ a: 1 })],
  ]
  for (const [label, make] of bad) {
    const c = base()
    c.log.append('runtime', 'compact', 'compaction', inTurnPayload(c.log, make(c)))
    assert.throws(() => c.log.deriveMessages(), /CAR-E-COMPACT-PAYLOAD/, `${label}：投影拒绝`)
    assert.throws(() => live(c.log), /CAR-E-COMPACT-PAYLOAD/, `${label}：liveSummaries 同样拒绝`)
  }
  // 指向自身之后的 compact
  const later = base()
  const firstSeq = later.log.events.length
  later.log.append('runtime', 'compact', 'compaction', inTurnPayload(later.log, [firstSeq + 2]))
  later.log.append('user', 'user', 'T9', '插在中间的事件')
  later.log.append('runtime', 'compact', 'compaction', inTurnPayload(later.log, []))
  assert.throws(() => later.log.deriveMessages(), /CAR-E-COMPACT-PAYLOAD/, 'supersedes 指向自身之后的 compact——取代未来的摘要在逻辑上不成立')
  // 生效的是常规压缩时也校验（前序虽不出站，坏载荷不静默）
  const regularEffective = base()
  regularEffective.log.append('runtime', 'compact', 'compaction', { summary: 'S', compactedUpTo: 4, compactedTurns: 1, compactedEvents: 1, supersedes: 'bad' })
  regularEffective.log.append('runtime', 'compact', 'compaction', { summary: 'S2', compactedUpTo: 6, compactedTurns: 1, compactedEvents: 1 })
  assert.throws(() => regularEffective.log.deriveMessages(), /CAR-E-COMPACT-PAYLOAD/, '常规生效：scope 内任一 compact 的 supersedes 坏载荷都拒绝')
  // 合法：空数组照常顺延；列全 = 恰一份
  const okEmpty = base()
  okEmpty.log.append('runtime', 'compact', 'compaction', inTurnPayload(okEmpty.log, []))
  assert.deepEqual(summaryTexts(okEmpty.log, { activeTurnId: 'T3' }), [summaryOf(okEmpty.regular), summaryOf(okEmpty.inTurn), '手工摘要'])
  const okFull = base()
  okFull.log.append('runtime', 'compact', 'compaction', inTurnPayload(okFull.log, [seqOf(okFull.regular), seqOf(okFull.inTurn)]))
  assert.deepEqual(summaryTexts(okFull.log, { activeTurnId: 'T3' }), ['手工摘要'])
  // 合并之前的快照看不到取代标记 → 旧摘要照常可见（取代标记晚于被取代的摘要落链是常态）
  const snapSeq = okFull.log.events.length - 1
  assert.deepEqual(
    okFull.log.deriveMessages(snapSeq, { activeTurnId: 'T3' }).filter((m) => m.role === 'system').map((m) => String(m.content)),
    [summaryOf(okFull.regular), summaryOf(okFull.inTurn)],
    '取代标记之前的前缀：旧摘要照常可见',
  )
})

test('S95-11 K-5：liveSummaries 的载荷校验与投影同形——生效摘要缺 summary / compactedUpTo、回合内缺必需键、前序摘要缺 summary → CAR-E-COMPACT-PAYLOAD；合并写入点同处拦下、不追加事件', () => {
  const check = (log: SessionLog, label: string): void => {
    assert.throws(() => log.deriveMessages(), /CAR-E-COMPACT-PAYLOAD/, `${label}：投影拒绝`)
    assert.throws(() => live(log), /CAR-E-COMPACT-PAYLOAD/, `${label}：liveSummaries 同样拒绝`)
  }
  const tail = { compactedTurns: 0, compactedEvents: 0 }
  const noSummary = chain({ regular: {}, inTurns: 1 }).log
  noSummary.append('runtime', 'compact', 'compaction', { summary: '', compactedUpTo: 8, ...tail })
  check(noSummary, '生效摘要 summary 为空')
  const noUpTo = chain({ regular: {}, inTurns: 1 }).log
  noUpTo.append('runtime', 'compact', 'compaction', { summary: 'S', ...tail })
  check(noUpTo, '生效摘要缺 compactedUpTo')
  const noTurnId = chain({ regular: {}, inTurns: 1 }).log
  noTurnId.append('runtime', 'compact', 'compaction', { summary: 'S', compactedUpTo: 8, ...tail, mode: 'in-turn', compactedSteps: 0, keptInputs: [] })
  check(noTurnId, '回合内生效摘要缺 turnId')
  const badKept = chain({ regular: {}, inTurns: 1 }).log
  badKept.append('runtime', 'compact', 'compaction', { summary: 'S', compactedUpTo: 8, ...tail, mode: 'in-turn', turnId: 'T3', compactedSteps: 0, keptInputs: ['x'] })
  check(badKept, '回合内生效摘要 keptInputs 混入非数字')
  // 前序摘要缺有效 summary（生效摘要自身合法）——顺延之前先校验
  const badPrior = chain({ regular: {}, inTurns: 1 }).log
  badPrior.append('runtime', 'compact', 'compaction', { summary: '', compactedUpTo: 8, ...tail })
  badPrior.append('runtime', 'compact', 'compaction', { summary: 'S', compactedUpTo: 10, ...tail, mode: 'in-turn', turnId: 'T3', compactedSteps: 0, keptInputs: [] })
  check(badPrior, '前序摘要缺有效 summary')
  // 合并写入点：算前序摘要走同一判据——坏载荷在追加之前拦下（此处把已落链的一条摘要就地改坏，模拟链上损坏）
  const atWrite = chain({ regular: {}, inTurns: 1 })
  ;(atWrite.inTurn[0]!.payload as { summary: string }).summary = ''
  steps(atWrite.log, 'T3', 4)
  const before = atWrite.log.events.length
  assert.throws(() => compact.applyCompaction(atWrite.log, { inTurn: IT('T3'), mergePriorSummaries: true }), /CAR-E-COMPACT-PAYLOAD/, '合并写入点拒绝')
  assert.equal(atWrite.log.events.length, before, '不追加任何事件')
})

// ==================== 兼容线 ====================

test('S95-9 兼容线：不开 mergePriorSummaries——compact 载荷无 supersedes 键、摘要器只收一个实参、投影与 1.29 逐字节一致', () => {
  const { log, regular, inTurn } = chain({ regular: {}, inTurns: 2 })
  assert.deepEqual(summaryTexts(log, { activeTurnId: 'T3' }), [summaryOf(regular!), summaryOf(inTurn[0]!), summaryOf(inTurn[1]!)], '1.29 形态：常规 + 两条回合内逐条顺延')
  for (const ev of [regular!, ...inTurn]) assert.equal('supersedes' in (ev.payload as object), false)
  for (const ev of [...inTurn]) assert.equal(summaryOf(ev).includes('[合并摘要]'), false, '不开合并的缺省摘要不含合并头（前序摘要不并入正文）')
  assert.deepEqual(Object.keys(regular!.payload as object).sort(), ['compactedEvents', 'compactedTurns', 'compactedUpTo', 'summary'])
  assert.deepEqual(Object.keys(inTurn[0]!.payload as object).sort(), ['compactedEvents', 'compactedSteps', 'compactedTurns', 'compactedUpTo', 'keptInputs', 'mode', 'summary', 'turnId'])
})
