/**
 * s97 · Cordis CD-1（清单 C 组批一）：PluginDef.provides 声明面（totality on provision 的可检查形态）
 *
 * 判据：
 *  - 未声明 provides → 不校验（既有用例行为不变，零行为变更）；
 *  - 声明的 key 全部已提供且 provider 是本插件 → 挂载成功；
 *  - 声明 2 只提供 1（T-5）→ 加载期显式拒绝；声明的 key 由他插件提供（非本插件所有）→ 拒绝；
 *  - governanceSnapshot 的 provides 仍反映实际提供（声明值与实际值可对照）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/kernel/context.ts'

test('CD-1-1 未声明 provides：不校验，既有行为不变', () => {
  const ctx = new Context()
  ctx.plugin({ name: 'p', apply(c) { c.provide('svc', { v: 1 }) } })
  assert.equal(ctx.governanceSnapshot().plugins[0]!.state, 'ACTIVE')
  assert.deepEqual(ctx.governanceSnapshot().services, [{ name: 'svc', provider: 'p' }])
})

test('CD-1-2 声明 provides 且全部由本插件提供 → 挂载成功', () => {
  const ctx = new Context()
  ctx.plugin({ name: 'p', provides: ['a', 'b'], apply(c) { c.provide('a', 1); c.provide('b', 2) } })
  const snap = ctx.governanceSnapshot()
  assert.equal(snap.plugins[0]!.state, 'ACTIVE')
  assert.deepEqual(snap.plugins[0]!.provides.sort(), ['a', 'b'])
})

test('CD-1-3 声明 2 只提供 1（T-5）→ 加载期显式拒绝', () => {
  const ctx = new Context()
  assert.throws(
    () => ctx.plugin({ name: 'p', provides: ['a', 'b'], apply(c) { c.provide('a', 1) } }),
    /totality on provision/,
  )
})

test('CD-1-4 声明的 key 由他插件提供（非本插件所有）→ 拒绝', () => {
  const ctx = new Context()
  ctx.plugin({ name: 'owner', apply(c) { c.provide('a', 1) } })
  assert.throws(
    () => ctx.plugin({ name: 'p', provides: ['a'], apply() { /* 未提供 a，a 属 owner */ } }),
    /missing or not owned/,
  )
})

test('CD-1-5 provides 空数组 → 无校验项，挂载成功', () => {
  const ctx = new Context()
  ctx.plugin({ name: 'p', provides: [], apply() {} })
  assert.equal(ctx.governanceSnapshot().plugins[0]!.state, 'ACTIVE')
})

test('CD-1-6 声明面与实际面可对照：governanceSnapshot.provides 反映实际提供', () => {
  const ctx = new Context()
  ctx.plugin({ name: 'p', provides: ['a'], apply(c) { c.provide('a', 1); c.provide('extra', 2) } })
  const snap = ctx.governanceSnapshot()
  // 声明 ['a']，实际提供 ['a','extra']——声明是下界约束，实际可更多
  assert.deepEqual(snap.plugins[0]!.provides.sort(), ['a', 'extra'])
})