/**
 * s99 · Harness² H2-2（清单 C 组）：harness 现态只读投影 dumpHarnessSurface
 *
 * 判据：
 *  - 空态零漂移（核心）——不传 opts 时与 dumpAssembly 逐字节等价（新增键缺席而非 null）；
 *  - 注入用例——含敏感串的提示 / 工具描述经 redact，redactedCount 可见，原文不出现在输出；
 *  - 不导出提示原文（Q-H2-2）——prompt 组只出 source / fingerprint / redactedCount；
 *  - 指纹稳定性——同配置两次导出指纹相同，键序规范化（插入序不同指纹同）；
 *  - 六组字段域（prompt/tools/authz/memory/subagents/policy）；只读——不改运行时。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/kernel/context.ts'
import { dumpAssembly, dumpHarnessSurface } from '../src/governance/dump.ts'

const SENSITIVE = 'sk-' + 'ABCDEFGHIJKLMNOPQRSTUVWX1234567890'
function ctxWithPlugin(): Context {
  const ctx = new Context()
  ctx.plugin({ name: 'p', apply(c) { c.provide('svc', { v: 1 }) } })
  return ctx
}

test('H2-2-1 空态零漂移：不传 opts 与 dumpAssembly 逐字节等价', () => {
  const ctx = ctxWithPlugin()
  const a = dumpHarnessSurface(ctx)
  const b = dumpAssembly(ctx)
  assert.deepEqual(a, b)
  assert.equal(JSON.stringify(a), JSON.stringify(b))
  assert.deepEqual(Object.keys(a).sort(), ['pending', 'plugins', 'services'])
  // 空 opts 亦同形（无新增键）
  assert.deepEqual(dumpHarnessSurface(ctx, {}), b)
})

test('H2-2-2 注入用例：敏感提示 / 工具描述经 redact，redactedCount 可见，原文不出现', () => {
  const ctx = ctxWithPlugin()
  const s = dumpHarnessSurface(ctx, {
    prompt: { source: 'system-prompt', text: `你是助手。密钥 ${SENSITIVE} 不得外泄。` },
    tools: [{ name: 'fs_read', sideEffect: 'readonly', description: `读取文件 ${SENSITIVE}` }],
  })
  assert.ok((s.redactedCount ?? 0) >= 2, `redactedCount 可见（实际 ${s.redactedCount}）`)
  assert.ok((s.prompt?.redactedCount ?? 0) >= 1)
  assert.ok((s.tools?.[0]?.redactedCount ?? 0) >= 1)
  assert.ok(!JSON.stringify(s).includes(SENSITIVE), '输出不含密钥原文')
})

test('H2-2-3 不导出提示原文：prompt 组只出 source / fingerprint / redactedCount', () => {
  const ctx = ctxWithPlugin()
  const text = '系统提示原文内容 ABC'
  const s = dumpHarnessSurface(ctx, { prompt: { source: 'sp', text } })
  assert.deepEqual(Object.keys(s.prompt!).sort(), ['fingerprint', 'redactedCount', 'source'])
  assert.equal(s.prompt!.source, 'sp')
  assert.match(s.prompt!.fingerprint, /^[0-9a-f]{64}$/)
  assert.ok(!JSON.stringify(s).includes(text), '提示原文不出现')
})

test('H2-2-4 指纹稳定性：同配置两次相同；键序规范化（插入序不同指纹同）', () => {
  const ctx = ctxWithPlugin()
  const o1 = { authz: { capabilities: ['fs-read', 'fs-write'], rules: { a: 1, b: 2 } } }
  const o2 = { authz: { rules: { b: 2, a: 1 }, capabilities: ['fs-read', 'fs-write'] } }
  const s1 = dumpHarnessSurface(ctx, o1)
  const s2 = dumpHarnessSurface(ctx, o2)
  assert.equal(s1.authz!.fingerprint, s2.authz!.fingerprint, '键序规范化 → 指纹同')
  assert.equal(dumpHarnessSurface(ctx, o1).authz!.fingerprint, s1.authz!.fingerprint, '两次导出指纹同')
  // policy 指纹
  const p1 = dumpHarnessSurface(ctx, { policy: { compaction: { x: 1, y: 2 }, continuation: { mode: 'auto' } } })
  const p2 = dumpHarnessSurface(ctx, { policy: { continuation: { mode: 'auto' }, compaction: { y: 2, x: 1 } } })
  assert.equal(p1.policy!.compactionFingerprint, p2.policy!.compactionFingerprint)
  assert.match(p1.policy!.compactionFingerprint!, /^[0-9a-f]{64}$/)
})

test('H2-2-5 六组字段域：按需出现，缺席而非 null', () => {
  const ctx = ctxWithPlugin()
  const s = dumpHarnessSurface(ctx, {
    tools: [{ name: 'fs_write', sideEffect: 'write' }],
    authz: { capabilities: ['fs-write'] },
    memory: { budgetChars: 8000, entryCount: 3, indexDrift: 0 },
    subagents: { types: ['explore', 'general'] },
    policy: { compaction: { enabled: true } },
  })
  assert.equal(s.tools![0]!.name, 'fs_write')
  assert.equal(s.tools![0]!.sideEffect, 'write')
  assert.deepEqual(s.authz!.capabilities, ['fs-write'])
  assert.deepEqual(s.memory, { budgetChars: 8000, entryCount: 3, indexDrift: 0 })
  assert.deepEqual(s.subagents!.types, ['explore', 'general'])
  assert.ok(s.policy!.compactionFingerprint)
  assert.equal(s.policy!.continuationFingerprint, null, '未装配的 policy 子项 = null（组内）')
  assert.equal('prompt' in s, false, '未装配的组缺席而非 null')
})

test('H2-2-6 只读：dump 不改运行时（governanceSnapshot 前后一致）', () => {
  const ctx = ctxWithPlugin()
  const before = JSON.stringify(ctx.governanceSnapshot())
  dumpHarnessSurface(ctx, { prompt: { source: 'sp', text: SENSITIVE }, tools: [{ name: 't', description: SENSITIVE }] })
  assert.equal(JSON.stringify(ctx.governanceSnapshot()), before)
})