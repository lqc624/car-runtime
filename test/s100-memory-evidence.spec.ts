/**
 * s100 · Harness² H2-1（清单 C 组）：经验条目的执行证据准入（MemoryEntry.evidence 可选键 + 透传 + rollback 同构）
 *
 * 判据：
 *  - write 声明 evidence → 条目与链上 memory 事件 payload 均带 evidence；
 *  - 空态零漂移（核心）——未声明 evidence 的条目 / 链事件 / index.md 逐字节不变（无 evidence 键）；
 *  - edit 显式键覆盖 / null 清空 / 未触碰继承（tags 同构）；
 *  - rollback 后 evidence 随版本栈正确回退；
 *  - evidence 不进召回匹配键面（tags ∪ keywords 确定性召回，Z-5）；不进注入预算口径（正文字符数）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionLog, MemoryStore, recallMemories, loadMemoryForInjection } from '../src/seam.ts'

function fresh(): { store: MemoryStore; log: SessionLog } {
  return { store: new MemoryStore(mkdtempSync(join(tmpdir(), 's100-mem-'))), log: new SessionLog('s100') }
}
const memEvents = (log: SessionLog) => log.events.filter((e) => e.kind === 'memory')

test('H2-1-1 write 声明 evidence：条目与链事件 payload 均带 evidence', () => {
  const { store, log } = fresh()
  const e = store.write(log, { text: '部署前先跑 smoke', tags: ['部署'], evidence: { seqs: [3, 5], kind: 'tool-result' } })
  assert.deepEqual(e.evidence, { seqs: [3, 5], kind: 'tool-result' })
  const p = memEvents(log)[0]!.payload as Record<string, unknown>
  assert.deepEqual(p['evidence'], { seqs: [3, 5], kind: 'tool-result' })
  // 落盘回读一致
  assert.deepEqual(store.get(e.id)!.evidence, { seqs: [3, 5], kind: 'tool-result' })
})

test('H2-1-2 空态零漂移：未声明 evidence → 条目 / 链事件 / index 无 evidence 键', () => {
  const { store, log } = fresh()
  const e = store.write(log, { text: '普通条目', tags: ['x'] })
  assert.equal('evidence' in e, false)
  const p = memEvents(log)[0]!.payload as Record<string, unknown>
  assert.equal('evidence' in p, false)
  assert.ok(!JSON.stringify(store.list()).includes('evidence'))
})

test('H2-1-3 edit：显式设置 / null 清空 / 未触碰继承', () => {
  const { store, log } = fresh()
  const e = store.write(log, { text: 'v1', evidence: { seqs: [1], kind: 'turn-end' } })
  // 未触碰 evidence（edit 只改 text）→ 继承
  const e2 = store.edit(log, e.id, 'v2')
  assert.deepEqual(e2.evidence, { seqs: [1], kind: 'turn-end' })
  // 显式设置新 evidence
  const e3 = store.edit(log, e.id, 'v3', undefined, { evidence: { shotIds: ['shot-1'], kind: 'screenshot' } })
  assert.deepEqual(e3.evidence, { shotIds: ['shot-1'], kind: 'screenshot' })
  // null 清空
  const e4 = store.edit(log, e.id, 'v4', undefined, { evidence: null })
  assert.equal('evidence' in e4, false)
})

test('H2-1-4 rollback：evidence 随版本栈正确回退', () => {
  const { store, log } = fresh()
  const e = store.write(log, { text: 'v1', evidence: { seqs: [1], kind: 'turn-end' } })
  store.edit(log, e.id, 'v2', undefined, { evidence: { seqs: [9], kind: 'tool-result' } })
  assert.deepEqual(store.get(e.id)!.evidence, { seqs: [9], kind: 'tool-result' })
  const back = store.rollback(log, e.id)
  assert.deepEqual(back!.evidence, { seqs: [1], kind: 'turn-end' }, '回退到 write 初始版的 evidence')
  assert.deepEqual(store.get(e.id)!.evidence, { seqs: [1], kind: 'turn-end' })
})

test('H2-1-5 evidence 不进召回匹配键面：仅 tags ∪ keywords 确定性匹配', () => {
  const { store, log } = fresh()
  // evidence.seqs 含数字 999，但 tags/keywords 不含查询词 → 不召回
  store.write(log, { text: '无关正文', tags: ['alpha'], evidence: { seqs: [999], kind: 'tool-result' } })
  const miss = recallMemories(store, '完全无关的查询 beta', { budgetChars: 8000 })
  assert.equal(miss.count, 0, 'evidence 不构成召回键')
  const hit = recallMemories(store, 'alpha 相关', { budgetChars: 8000 })
  assert.equal(hit.count, 1, 'tags 命中照常')
})

test('H2-1-6 evidence 不进注入预算口径：字符数只算正文', () => {
  const { store, log } = fresh()
  store.write(log, { text: '短正文', evidence: { seqs: Array.from({ length: 100 }, (_, i) => i), kind: 'tool-result' } })
  const inj = loadMemoryForInjection(store, { budgetChars: 8000 })
  // 正文字符数 = 「短正文」3 字 + 索引行格式开销，远小于 evidence 的 100 个 seq——evidence 不计入
  assert.ok(inj.totalChars < 100, `注入字符数只算正文（实际 ${inj.totalChars}）`)
  assert.equal(inj.count, 1)
})