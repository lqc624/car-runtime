/**
 * s102 · Cordis 批二收尾——登记待令三件（2027-01-02 用户令「内核三件登记项」= 按建议裁决）
 *
 * 出处：《Cordis批二-CD3-CD7-落码记录-2027-01-01.md》§2 已知边界 2 / 3 + §4 登记待令
 *  - ① Q-CD4 顺序断言：不销项、维持补做——无代码改动，断言面仍由 s101 Q-CD4-1~3 钉住
 *  - ② Context 级惯性（边界 2）：disposeRuntime 在途只跑一次，并发调用返回同一个 Promise。
 *    实际危害面 = 根作用域 disposer 没有 fiber 级惯性，两次重叠调用每个根 disposer 跑两遍（CD-4-6 实证）
 *  - ③ 根作用域 effect 卸载后拒绝（边界 3）：口径修正为「disposeRuntime 在途期间拒绝」——
 *    「落定后永久拒绝」会破 s25 M8 钉住的「回卷后可重注册」契约（llm.ts 头注同源）；
 *    真正的静默丢失窗口 = 在途期间注册的 disposer 被本次回卷末尾的清空抹掉、永不回卷
 * 归族：② = CD-4 惯性延到 Context 级（CD-4-5~）；③ = CD-3 先停止提供延到根作用域（CD-3-4~）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, type DisposeReport } from '../src/kernel/context.ts'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}
const stateOf = (ctx: Context, name: string): string => ctx.governanceSnapshot().plugins.find((p) => p.name === name)!.state
const ROOT_UNLOADING = /^CAR-E-KERNEL-UNLOADING: root context is DISPOSING — effect "late" rejected（A010005）$/
const EMPTY = { unloaded: [], order: [], errors: [] }

// ==================== ② Context 级惯性（CD-4 延到整体卸载） ====================

test('CD-4-5 并发 disposeRuntime（T-2 的 Context 级形态）：同一个 Promise、同一份报告，disposer 只跑一次；opts 以首次调用为准', async () => {
  const ctx = new Context()
  let n = 0
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => async () => { n++; await sleep(20) }, 't') })
  const p1 = ctx.disposeRuntime()
  const p2 = ctx.disposeRuntime({ order: 'concurrent' })
  assert.equal(p1, p2, '同一个 Promise')
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1, r2)
  assert.equal(n, 1)
  assert.deepEqual(r1.unloaded, ['x'])
  assert.equal(stateOf(ctx, 'x'), 'DISPOSED')
})

test('CD-4-6 根作用域 disposer 不重复执行（两次重叠调用的实际危害面）：每个根 disposer 恰跑 1 次、注册逆序', async () => {
  const ctx = new Context()
  const ran: string[] = []
  ctx.effect(() => async () => { ran.push('r1'); await sleep(5) }, 'r1')
  ctx.effect(() => async () => { ran.push('r2'); await sleep(5) }, 'r2')
  const [a, b] = await Promise.all([ctx.disposeRuntime(), ctx.disposeRuntime()])
  assert.deepEqual(ran, ['r2', 'r1'], '落码前 = [r2, r2, r1, r1]：每个根 disposer 跑了两遍')
  assert.equal(a, b)
  assert.deepEqual(a.errors, [])
})

test('CD-4-7 同步重入（根 disposer 内同步再调 disposeRuntime）：拿到的仍是在途那一个，根 disposer 不二次执行', async () => {
  const ctx = new Context()
  let n = 0
  let entered = false // 独立标志：inner 的赋值要等内层调用返回才完成，用它做守卫在无惯性时是无限同步递归（栈溢出崩进程）
  let inner: Promise<DisposeReport> | null = null
  ctx.effect(() => () => { n++; if (!entered) { entered = true; inner = ctx.disposeRuntime() } }, 'r1')
  const outer = ctx.disposeRuntime()
  await outer
  assert.equal(inner, outer)
  assert.equal(n, 1)
})

test('CD-4-8 落定后再调用 = 新一轮（不是同一个 Promise）：回卷后新注册的根 effect / 插件由下一轮回卷', async () => {
  const ctx = new Context()
  let r1 = 0, r2 = 0, px = 0
  ctx.effect(() => () => { r1++ }, 'r1')
  const firstP = ctx.disposeRuntime()
  const first = await firstP
  assert.equal(r1, 1)
  ctx.effect(() => () => { r2++ }, 'r2')
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => () => { px++ }, 't') })
  const secondP = ctx.disposeRuntime()
  assert.notEqual(secondP, firstP)
  const second = await secondP
  assert.equal(r1, 1, '已回卷的不重复执行')
  assert.equal(r2, 1)
  assert.equal(px, 1)
  assert.deepEqual(first, EMPTY)
  assert.deepEqual(second.unloaded, ['x'])
})

test('CD-4-9 整体卸载失败（依赖环）：并发调用都拿到同一个拒绝，落定后根作用域恢复可注册、可再次整体卸载', async () => {
  const ctx = new Context()
  let r1 = 0, r2 = 0
  ctx.effect(() => () => { r1++ }, 'r1')
  ctx.plugin({ name: 'B', inject: ['aSvc'], apply: (c) => c.provide('bSvc', {}) }) // PENDING
  ctx.provide('aSvc', 1, 'A') // B 解锁并挂载
  ctx.plugin({ name: 'A', apply: (c) => { c.get('bSvc') } }) // 运行时边 A→B；声明边 B→A → 环
  const p1 = ctx.disposeRuntime()
  const p2 = ctx.disposeRuntime()
  // 先接住两边的拒绝（落码前是两个 Promise，各自都要接，避免 unhandled rejection 干扰对拍），再断言同一性
  const outcomes = await Promise.allSettled([p1, p2])
  assert.equal(p1, p2, '同一个 Promise')
  assert.deepEqual(outcomes.map((o) => o.status), ['rejected', 'rejected'])
  assert.match((outcomes[0] as PromiseRejectedResult).reason.message, /dependency cycle/)
  assert.equal(r1, 0, '分层失败发生在根回卷之前，根 disposer 未执行')
  ctx.effect(() => () => { r2++ }, 'r2') // 落定即清标志 → 不抛
  await ctx.unload('A') // 拆环
  const again = await ctx.disposeRuntime()
  assert.equal(r1, 1)
  assert.equal(r2, 1)
  assert.deepEqual(again.unloaded, ['B'])
  assert.deepEqual(again.errors, [])
})

test('CD-4-10 惯性不改变跨调用的层序（strict-topo）：首轮在途时并发调用，consumer 仍先于 provider、两边同一份报告、不触发顺序断言', async () => {
  const ctx = new Context()
  const gate = deferred()
  const done: string[] = []
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', {}); c.effect(() => () => { done.push('db') }, 'db-teardown') } })
  ctx.plugin({ name: 'cache', inject: ['dbConn'], apply: (c) => { c.get('dbConn'); c.effect(() => async () => { await gate.promise; done.push('cache') }, 'cache-teardown') } })
  const p1 = ctx.disposeRuntime()
  await sleep(5) // 首轮已进入 cache 的回卷（在途）
  const p2 = ctx.disposeRuntime()
  await sleep(5)
  assert.deepEqual(done, [], 'provider 未先撤')
  gate.resolve()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1, r2)
  assert.deepEqual(done, ['cache', 'db'])
  assert.deepEqual(r1.order, ['cache', 'db'])
  assert.deepEqual(r1.errors, [])
})

// ==================== ③ 根作用域 effect：整体卸载在途期间拒绝（CD-3 延到根作用域） ====================

test('CD-3-4 在途期间向根作用域注册 effect（根 disposer 内，不自行捕获）：显式拒绝 CAR-E-KERNEL-UNLOADING 进报告，body 与晚到 disposer 都不执行', async () => {
  const ctx = new Context()
  let lateBodyRan = false
  let lateDisposerRan = false
  ctx.effect(() => () => {
    ctx.effect(() => { lateBodyRan = true; return () => { lateDisposerRan = true } }, 'late')
  }, 'r1')
  const report = await ctx.disposeRuntime()
  assert.equal(lateBodyRan, false, '被拒绝的 effect body 不执行（先停止提供）')
  assert.equal(lateDisposerRan, false, '晚到 disposer 不执行')
  assert.equal(report.errors.length, 1)
  assert.equal(report.errors[0]!.plugin, '<root>')
  assert.equal(report.errors[0]!.label, 'r1')
  assert.match((report.errors[0]!.error as Error).message, ROOT_UNLOADING)
  assert.deepEqual(await ctx.disposeRuntime(), EMPTY, '无滞留：下一轮回卷是空的')
})

test('CD-3-5 在途的 fiber 回卷阶段向根作用域注册：同样拒绝、由 fiber 级逐项隔离收进报告，不滞留到下一轮', async () => {
  const ctx = new Context()
  let lateDisposerRan = false
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => () => { ctx.effect(() => () => { lateDisposerRan = true }, 'late') }, 'e1') })
  const first = await ctx.disposeRuntime()
  assert.equal(first.errors.length, 1)
  assert.equal(first.errors[0]!.plugin, 'x')
  assert.equal(first.errors[0]!.label, 'e1')
  assert.match((first.errors[0]!.error as Error).message, ROOT_UNLOADING)
  assert.deepEqual(first.unloaded, ['x'])
  assert.equal(stateOf(ctx, 'x'), 'DISPOSED')
  const second = await ctx.disposeRuntime()
  assert.equal(lateDisposerRan, false, '无滞留：下一轮回卷不会跑到它')
  assert.deepEqual(second, EMPTY)
})

test('CD-3-6 在途期间外部注册同样拒绝（不只 disposer 内）；回卷落定后恢复可注册——回卷后可重注册（M8 契约），由下一轮回卷', async () => {
  const ctx = new Context()
  const gate = deferred()
  let bodyRan = false
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => async () => { await gate.promise }, 't') })
  const rt = ctx.disposeRuntime()
  let during: unknown = null
  try { ctx.effect(() => { bodyRan = true; return () => {} }, 'late') } catch (e) { during = e }
  assert.ok(during instanceof Error, '在途期间：显式拒绝')
  assert.match((during as Error).message, ROOT_UNLOADING)
  assert.equal(bodyRan, false)
  gate.resolve()
  await rt
  let again = 0
  ctx.effect(() => () => { again++ }, 'again') // 落定后：不抛
  await ctx.disposeRuntime()
  assert.equal(again, 1, '回卷后可重注册，且被下一轮回卷')
})

test('CD-3-7 拒绝面只在整体卸载在途：单 fiber unload 进行中根作用域照常可注册（不扩面）', async () => {
  const ctx = new Context()
  const gate = deferred()
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => async () => { await gate.promise }, 't') })
  void ctx.unload('x') // x 在途，整体卸载未开始
  let n = 0
  ctx.effect(() => () => { n++ }, 'ok') // 不抛
  gate.resolve()
  await sleep(5)
  assert.equal(stateOf(ctx, 'x'), 'DISPOSED')
  await ctx.disposeRuntime()
  assert.equal(n, 1, '整体卸载未在途时注册的根 effect 由整体卸载回卷')
})
