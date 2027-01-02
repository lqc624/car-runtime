/**
 * I-2（G/I-CONF-1 = A，2027-01-02 九篇裁决清单 H17）· deriveMessages opt-in 画像取代（S103）
 *
 * 设计：《桌面端助理菜单-G批I批验收设计与八层对照-2026-12-30》§4.5 A + §5.2 I-K-01~06
 *（稿内拟名 s101 被 Cordis 批二占用，落码改 s103）。
 *
 * 判据：
 *  - 严格 opt-in：只有 meta.injection='user-profile' 且 meta.replace===true 的字符串 system 事件是取代者；
 *    其之前的全部 user-profile 注入不再出站；空载荷 clear 不出站（不塞空 system 消息）；
 *  - N1 前缀快照自洽（核心）：取代关系只看 upTo 前缀切片——取代者落链之前发起的快照重算与旧版逐字节一致；
 *  - 旧链与旧形态零漂移（核心）：无 meta.replace 的 user-profile 注入 / persona / repo-wiki / 其它 injection
 *    的多条字符串注入全部照常出站；
 *  - 与 compact 协同：摘要照常出站、被折叠的旧画像不复活、存活画像文本恰 1 份；
 *  - 链不改写：events 仍保留全部注入事件、verifyChain()===null；seam 运行时符号维持 55。
 *
 * 红绿对拍：I-K-01 / 02 / 03 / 05 在 HEAD（1.31.0 + Cordis 批二）为红，I-K-04 / 06 为绿（守卫）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionLog } from '../src/session/log.ts'

const PROFILE = 'user-profile'
const systems = (msgs: Array<{ role: string; content: unknown }>): string[] =>
  msgs.filter(m => m.role === 'system').map(m => String(m.content))
const inject = (log: SessionLog, text: string, meta: Record<string, unknown> = { injection: PROFILE, replace: true }) =>
  log.append('user', 'system', 'profile', text, meta)

test('I-K-01 带 replace:true 的第二条 user-profile 覆盖第一条；链上两条注入事件保留且 verifyChain 完整', () => {
  const log = new SessionLog()
  inject(log, 'PROFILE-P1')
  log.append('user', 'user', 'T1', 'question')
  log.append('model', 'assistant', 'T1', 'answer')
  inject(log, 'PROFILE-P2')
  const msgs = log.deriveMessages()
  assert.deepEqual(systems(msgs), ['PROFILE-P2'], 'system 只含 P2 一条，P1 不再出站')
  assert.ok(!JSON.stringify(msgs).includes('PROFILE-P1'), 'P1 在整个投影里不出现')
  const inj = log.events.filter(e => e.kind === 'system' && e.meta?.injection === PROFILE)
  assert.equal(inj.length, 2, '链上注入事件未删除（append-only）')
  assert.equal(log.verifyChain(), null, '哈希链完整（事件未改写）')
})

test('I-K-02 clear 空 payload 出站跳过：P1 / P2 / 空 system 均不出站，user 消息仍在', () => {
  const log = new SessionLog()
  inject(log, 'PROFILE-P1')
  log.append('user', 'user', 'T1', 'question')
  inject(log, 'PROFILE-P2')
  inject(log, '')
  const msgs = log.deriveMessages()
  assert.deepEqual(systems(msgs), [], '无任何 system 消息（含空串）')
  assert.ok(msgs.some(m => m.role === 'user' && m.content === 'question'), 'user 消息仍在')
  assert.ok(!JSON.stringify(msgs).includes('PROFILE-'), 'P1 / P2 均不出现')
})

test('I-K-03 N1 前缀快照自洽（核心）：S1 含 P1 / S2 只含 P2 / S3 无画像，assertModelVisibleLogged ok', () => {
  const log = new SessionLog()
  inject(log, 'PROFILE-P1')
  log.append('user', 'user', 'T1', 'q1')
  const s1 = log.snapshotModelRequest()
  inject(log, 'PROFILE-P2')
  log.append('user', 'user', 'T2', 'q2')
  const s2 = log.snapshotModelRequest()
  inject(log, '')
  log.append('user', 'user', 'T3', 'q3')
  const s3 = log.snapshotModelRequest()
  assert.deepEqual(systems(s1.request), ['PROFILE-P1'], 'S1 快照（取代者落链前发起）仍含 P1')
  assert.deepEqual(systems(s2.request), ['PROFILE-P2'], 'S2 快照只含 P2')
  assert.deepEqual(systems(s3.request), [], 'S3 快照无画像')
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true }, '全部快照与前缀投影重算逐字节一致（N1）')
  // 末条 user 保持末位（投影形态不受过滤影响）
  const msgs = log.deriveMessages()
  assert.equal(msgs.at(-1)?.role, 'user', '末条仍为 user')
  assert.deepEqual(systems(msgs), [])
})

test('I-K-03b activeTurnId 口径快照同自洽（steerSkip 过滤与取代规则叠加）', () => {
  const log = new SessionLog()
  inject(log, 'PROFILE-P1')
  log.append('user', 'user', 'T1', 'q1')
  const s1 = log.snapshotModelRequest({ activeTurnId: 'T1' })
  inject(log, 'PROFILE-P2')
  log.append('user', 'user', 'T2', 'q2')
  log.append('model', 'assistant', 'T1', 'late') // 活跃回合 T1 的后续事件
  const s2 = log.snapshotModelRequest({ activeTurnId: 'T1' })
  assert.deepEqual(systems(s1.request), ['PROFILE-P1'])
  assert.deepEqual(systems(s2.request), ['PROFILE-P2'])
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true })
})

test('I-K-04 旧链与旧形态零漂移（核心）：无 replace 的 user-profile / persona / repo-wiki / 其它 injection 全部照常出站', () => {
  // A：仿 1.31.0——两条无 meta.replace 的 user-profile 注入 → 都在
  const a = new SessionLog()
  inject(a, 'PROFILE-P1', { injection: PROFILE })
  a.append('user', 'user', 'T1', 'q')
  inject(a, 'PROFILE-P2', { injection: PROFILE })
  assert.deepEqual(systems(a.deriveMessages()), ['PROFILE-P1', 'PROFILE-P2'], '旧形态两条都在（逐字节不变）')
  // 旧形态空串注入（1.31.0 不产生，但若有）照旧出站——step 3 只认 opt-in
  inject(a, '', { injection: PROFILE })
  assert.deepEqual(systems(a.deriveMessages()), ['PROFILE-P1', 'PROFILE-P2', ''], '非 opt-in 空串不受影响')
  // B：persona / repo-wiki 多条字符串注入 → 全部出站
  const b = new SessionLog()
  b.append('user', 'system', 'ctx', 'PERSONA-1', { injection: 'persona' })
  b.append('user', 'system', 'ctx', 'WIKI-1', { injection: 'repo-wiki' })
  b.append('user', 'user', 'T1', 'q')
  b.append('user', 'system', 'ctx', 'PERSONA-2', { injection: 'persona' })
  b.append('user', 'system', 'ctx', 'WIKI-2', { injection: 'repo-wiki' })
  assert.deepEqual(systems(b.deriveMessages()), ['PERSONA-1', 'WIKI-1', 'PERSONA-2', 'WIKI-2'], '其它 injection 全部照常出站')
  // C：带 meta.replace 但 injection 非 user-profile → 不受本过滤影响；且 wiki 的 replace 不算取代者（不连带删画像）
  const c = new SessionLog()
  inject(c, 'PROFILE-P0')
  c.append('user', 'system', 'ctx', 'WIKI-A', { injection: 'repo-wiki', replace: true })
  c.append('user', 'user', 'T1', 'q')
  c.append('user', 'system', 'ctx', 'WIKI-B', { injection: 'repo-wiki', replace: true })
  assert.deepEqual(systems(c.deriveMessages()), ['PROFILE-P0', 'WIKI-A', 'WIKI-B'], '本批只 opt-in user-profile（wiki 的 replace 不是取代者）')
  // D：replace 非 true（字符串 / 1）→ 不算取代者
  const d = new SessionLog()
  inject(d, 'PROFILE-P1')
  inject(d, 'PROFILE-P2', { injection: PROFILE, replace: 'true' })
  assert.deepEqual(systems(d.deriveMessages()), ['PROFILE-P1', 'PROFILE-P2'], 'replace 必须 === true')
  // E：对象形态 system 叙事不受影响（照旧不投影）
  const e = new SessionLog()
  inject(e, 'PROFILE-P1')
  e.append('plugin', 'system', 'T1', { type: 'browser/open' }, { injection: PROFILE, replace: true })
  assert.deepEqual(systems(e.deriveMessages()), ['PROFILE-P1'], '对象形态不是取代者，也不投影')
  for (const l of [a, b, c, d, e]) assert.equal(l.verifyChain(), null)
})

test('I-K-05 与 compact 活区间协同：摘要照常出站、被折叠旧画像不复活、存活画像恰 1 份、N1 ok', () => {
  // 变体 1：P1 仍在活区间 → 追加 replace P2 → P1 被 win 规则移除
  const l1 = new SessionLog()
  l1.append('user', 'user', 'T1', 'q1')
  l1.append('model', 'assistant', 'T1', 'a1')
  inject(l1, 'PROFILE-P1')
  l1.append('user', 'user', 'T2', 'q2')
  l1.append('runtime', 'compact', 'compaction', { summary: 'SUMMARY-1', compactedUpTo: 2, compactedTurns: 1, compactedEvents: 2 })
  inject(l1, 'PROFILE-P2')
  l1.append('user', 'user', 'T3', 'q3')
  l1.snapshotModelRequest()
  const m1 = l1.deriveMessages()
  assert.deepEqual(systems(m1), ['SUMMARY-1', 'PROFILE-P2'], '摘要照常 + 存活画像恰 P2 一份')
  assert.ok(!JSON.stringify(m1).includes('PROFILE-P1'), '活区间旧画像被取代')
  assert.deepEqual(l1.assertModelVisibleLogged(), { ok: true })
  // 变体 2：P1 已被折叠吞掉（seq < compactedUpTo）→ 重注 P2 → 摘要 + P2，P1 不复活
  const l2 = new SessionLog()
  inject(l2, 'PROFILE-P1')
  l2.append('user', 'user', 'T1', 'q1')
  l2.append('model', 'assistant', 'T1', 'a1')
  l2.append('runtime', 'compact', 'compaction', { summary: 'SUMMARY-2', compactedUpTo: 3, compactedTurns: 1, compactedEvents: 3 })
  inject(l2, 'PROFILE-P2')
  l2.append('user', 'user', 'T2', 'q2')
  l2.snapshotModelRequest()
  const m2 = l2.deriveMessages()
  assert.deepEqual(systems(m2), ['SUMMARY-2', 'PROFILE-P2'], '折叠后的重注只剩 P2')
  assert.deepEqual(l2.assertModelVisibleLogged(), { ok: true })
  // 变体 3：折叠后 clear → 只有摘要
  inject(l2, '')
  l2.append('user', 'user', 'T3', 'q3')
  l2.snapshotModelRequest()
  assert.deepEqual(systems(l2.deriveMessages()), ['SUMMARY-2'], '折叠后 clear 只剩摘要')
  assert.deepEqual(l2.assertModelVisibleLogged(), { ok: true })
})

test('I-K-06 seam 导出零变化：运行时符号维持 55（本补丁只改 deriveMessages 内部实现）', async () => {
  const seam = await import('../src/seam.ts')
  assert.equal(Object.keys(seam).length, 55, 'seam 运行时符号数不变')
})

test('I-K-07 upTo 前缀切片：取代者之后的调用方按 upTo 取旧前缀仍得旧投影（直接调 deriveMessages(upTo)）', () => {
  const log = new SessionLog()
  inject(log, 'PROFILE-P1')
  log.append('user', 'user', 'T1', 'q1')
  const atWin = log.events.length // P2 将落在该 seq
  inject(log, 'PROFILE-P2')
  assert.deepEqual(systems(log.deriveMessages(atWin)), ['PROFILE-P1'], 'upTo=取代者 seq → 前缀不含取代者，P1 可见')
  assert.deepEqual(systems(log.deriveMessages(atWin + 1)), ['PROFILE-P2'], 'upTo 越过取代者 → 只剩 P2')
})
