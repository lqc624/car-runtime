/**
 * s101 · Cordis 批二 CD-3~CD-7 + Q-CD4（清单 C 组，2027-01-01 用户令「Cordis 批二 CD-3~CD-7」）
 *
 * 裁决出处：《Cordis可逆副作用与汇流定理借鉴与CAR内核优化设计-2026-12-21.md》§4 批二 / §7.1
 *  - CD-3 卸载进行中拒绝新注册（先停止提供）——T-7 两条路径由「静默消失」变「显式报错」
 *  - CD-4 卸载惯性（进行中的转换只跑一次）——T-2 由 2 次变 1 次；disposeRuntime 对在途卸载改为等待
 *  - CD-5 失败语义对齐（失败回到未激活，且不外溢）——T-3 / T-4 / T-9
 *  - CD-6 依赖图补全，方案甲（运行时依赖登记）——T-8 在 strict-topo 下读到未撤销的 provider
 *  - CD-7 concurrent 语义修正：(a) fiber 内逆序串行（T-1）(b) 全并发 + 排空守卫（T-6）
 *  - Q-CD4 顺序断言 A010004 只对 strict-topo 有意义：补做（违规中止该 fiber、留痕 DisposeReport.errors）
 *
 * 探针对照：poc5-unload-probe.ts 的 T-1~T-9 在批二落码后逐项转绿（T-5 已由批一 CD-1 覆盖）。
 * 零漂移口径：成功加载路径（CLI 装配：apply 内只 provide）行为不变；根作用域 effect / provide 不在裁决面。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, type DisposeReport, type PluginContext } from '../src/kernel/context.ts'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}
const stateOf = (ctx: Context, name: string): string => ctx.governanceSnapshot().plugins.find((p) => p.name === name)!.state
const UNLOADING = /^CAR-E-KERNEL-UNLOADING: plugin "x" is (DISPOSING|DISPOSED|FAILED) — effect "late" rejected（A010005）$/

// ==================== CD-3 卸载进行中拒绝新注册（先停止提供） ====================

test('CD-3-1 卸载进行中注册新 effect（disposeRuntime 路径，T-7）：显式拒绝 CAR-E-KERNEL-UNLOADING，晚到 disposer 不执行', async () => {
  const ctx = new Context()
  let lateBodyRan = false
  let lateDisposerRan = false
  ctx.plugin({
    name: 'x', apply: (c) => {
      c.effect(() => () => {}, 'e1')
      // 回卷序第 1 的 disposer 里注册新 effect——不自行捕获，由 disposeRuntime 的逐项隔离收进报告
      c.effect(() => () => { c.effect(() => { lateBodyRan = true; return () => { lateDisposerRan = true } }, 'late') }, 'e2')
    },
  })
  const report = await ctx.disposeRuntime()
  assert.equal(lateBodyRan, false, '被拒绝的 effect body 不执行（先停止提供）')
  assert.equal(lateDisposerRan, false, '晚到 disposer 不执行')
  assert.equal(report.errors.length, 1)
  assert.equal(report.errors[0]!.plugin, 'x')
  assert.equal(report.errors[0]!.label, 'e2')
  assert.match((report.errors[0]!.error as Error).message, UNLOADING)
  assert.equal(stateOf(ctx, 'x'), 'DISPOSED')
  assert.equal(ctx.governanceSnapshot().plugins[0]!.effects, 0, '回卷清单无残留')
})

test('CD-3-2 卸载进行中注册新 effect（unload 路径，T-7）：拒绝原因可被 disposer 捕获，晚到 disposer 不执行', async () => {
  const ctx = new Context()
  let lateDisposerRan = false
  let rejected: unknown = null
  ctx.plugin({
    name: 'x', apply: (c) => {
      c.effect(() => () => {}, 'e1')
      c.effect(() => () => {
        try { c.effect(() => () => { lateDisposerRan = true }, 'late') } catch (e) { rejected = e }
      }, 'e2')
    },
  })
  const report = await ctx.unload('x')
  assert.ok(rejected instanceof Error)
  assert.match((rejected as Error).message, UNLOADING)
  assert.equal(lateDisposerRan, false)
  assert.deepEqual(report.errors, [], 'disposer 自行捕获 → 不进报告')
  assert.deepEqual(report.unloaded, ['x'])
  assert.equal(stateOf(ctx, 'x'), 'DISPOSED')
})

test('CD-3-3 卸载完成后 / 加载失败后持有旧 ctx 再注册 effect：同样显式拒绝', async () => {
  const ctx = new Context()
  let cx!: PluginContext
  ctx.plugin({ name: 'x', apply: (c) => { cx = c } })
  await ctx.unload('x')
  // assert.throws 的正则对 String(err)（带 "Error: " 前缀）匹配，故不锚行首
  assert.throws(() => cx.effect(() => () => {}, 'late'), /CAR-E-KERNEL-UNLOADING: plugin "x" is DISPOSED — effect "late" rejected（A010005）$/)
  let cf!: PluginContext
  assert.throws(() => ctx.plugin({ name: 'f', apply: (c) => { cf = c; throw new Error('apply-boom') } }), /apply-boom/)
  assert.throws(() => cf.effect(() => () => {}, 'late'), /CAR-E-KERNEL-UNLOADING: plugin "f" is FAILED — effect "late" rejected（A010005）$/)
})

// ==================== CD-4 卸载惯性（进行中的转换只跑一次） ====================

test('CD-4-1 unload 进行中重复调用（T-2）：disposer 只执行 1 次，两次调用拿到同一个 Promise 与同一份报告', async () => {
  const ctx = new Context()
  let n = 0
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => async () => { n++; await sleep(20) }, 't') })
  const p1 = ctx.unload('x')
  const p2 = ctx.unload('x')
  assert.equal(p1, p2, '同一个 Promise')
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1, r2)
  assert.equal(n, 1)
  assert.deepEqual(r1.unloaded, ['x'])
  assert.equal(stateOf(ctx, 'x'), 'DISPOSED')
})

test('CD-4-2 同步 disposer 内重入 unload：拿到的仍是在途的那一个 Promise，不重复回卷', async () => {
  const ctx = new Context()
  let n = 0
  let inner: Promise<DisposeReport> | null = null
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => () => { n++; inner = ctx.unload('x') }, 't') })
  const outer = ctx.unload('x')
  await outer
  assert.equal(inner, outer)
  assert.equal(n, 1)
})

test('CD-4-3 disposeRuntime 遇在途卸载：其余 fiber 照常回卷，返回前等在途者卸完（不再「跳过且不等待」）', async () => {
  const ctx = new Context()
  const gate = deferred()
  let xRuns = 0
  let yRan = false
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => async () => { xRuns++; await gate.promise }, 'x-teardown') })
  ctx.plugin({ name: 'y', apply: (c) => c.effect(() => () => { yRan = true }, 'y-teardown') })
  void ctx.unload('x') // x 在途（DISPOSING）
  let returned = false
  const rt = ctx.disposeRuntime().then((r) => { returned = true; return r })
  await sleep(10)
  assert.equal(yRan, true, '本批次内的 ACTIVE fiber 照常回卷')
  assert.equal(returned, false, '在途卸载未完成前 disposeRuntime 不返回')
  assert.equal(stateOf(ctx, 'x'), 'DISPOSING')
  gate.resolve()
  const report = await rt
  assert.equal(stateOf(ctx, 'x'), 'DISPOSED')
  assert.equal(xRuns, 1, '在途者不被第二次回卷')
  assert.deepEqual(report.unloaded, ['y'], '在途者只等待、不列入本次报告（其结果由 unload 的报告承载）')
})

test('CD-4-4 卸载完成后再调 unload：返回同一个已完成 Promise（同一份报告），disposer 不再执行', async () => {
  const ctx = new Context()
  let n = 0
  ctx.plugin({ name: 'x', apply: (c) => c.effect(() => () => { n++ }, 't') })
  const first = ctx.unload('x')
  await first
  const again = ctx.unload('x')
  assert.equal(again, first)
  assert.deepEqual((await again).unloaded, ['x'])
  assert.equal(n, 1)
})

// ==================== CD-5 失败语义对齐（失败回到未激活，且不外溢） ====================

test('CD-5-1 单 fiber unload 中 disposer 抛错（T-3）：后续 disposer 继续执行、落 DISPOSED、错误进报告', async () => {
  const ctx = new Context()
  const ran: string[] = []
  ctx.plugin({
    name: 'x', apply: (c) => {
      c.effect(() => () => { ran.push('e1') }, 'e1') // 注册序第 1，回卷序最后
      c.effect(() => () => { ran.push('e2'); throw new Error('boom') }, 'e2')
      c.effect(() => () => { ran.push('e3') }, 'e3') // 回卷序第 1
    },
  })
  const report = await ctx.unload('x')
  assert.deepEqual(ran, ['e3', 'e2', 'e1'])
  assert.equal(report.errors.length, 1)
  assert.equal(report.errors[0]!.plugin, 'x')
  assert.equal(report.errors[0]!.label, 'e2')
  assert.equal((report.errors[0]!.error as Error).message, 'boom')
  assert.equal(stateOf(ctx, 'x'), 'DISPOSED')
  assert.equal(ctx.governanceSnapshot().plugins[0]!.effects, 0, '回卷清单清空')
  assert.deepEqual(report.unloaded, ['x'])
})

test('CD-5-2 apply 中途抛错（T-4）：已注册 effect 逆序回卷、fiber 落 FAILED、同名可重注册', () => {
  const ctx = new Context()
  const roll: string[] = []
  assert.throws(() => ctx.plugin({
    name: 'x', apply: (c) => {
      c.effect(() => () => { roll.push('e1') }, 'e1')
      c.effect(() => () => { roll.push('e2') }, 'e2')
      throw new Error('apply-boom')
    },
  }), /apply-boom/)
  assert.deepEqual(roll, ['e2', 'e1'], '抛错前注册的 effect 已逆序回卷')
  const f = ctx.governanceSnapshot().plugins.find((p) => p.name === 'x')!
  assert.equal(f.state, 'FAILED')
  assert.equal(f.effects, 0)
  assert.equal(f.effectLabels.length, 0)
  let remounted = false
  ctx.plugin({ name: 'x', apply: () => { remounted = true } })
  assert.equal(remounted, true, '同名重注册被接受并挂载')
  assert.equal(stateOf(ctx, 'x'), 'ACTIVE')
  assert.equal(ctx.governanceSnapshot().plugins.filter((p) => p.name === 'x').length, 1, '旧 FAILED fiber 被替换')
})

test('CD-5-3 provider 在 provide 之后才抛错（T-9）：服务未发布、consumer 保持 PENDING、仅 db 为 FAILED；好 provider 重注册后 consumer 解锁', () => {
  const ctx = new Context()
  const mounted: string[] = []
  ctx.plugin({ name: 'consumer', inject: ['dbConn'], apply: (c) => { c.get('dbConn'); mounted.push('consumer') } }) // 先注册 → PENDING
  assert.throws(() => ctx.plugin({
    name: 'db', apply: (c) => { c.provide('dbConn', { ok: true }); throw new Error('apply-boom-after-provide') },
  }), /apply-boom-after-provide/)
  assert.deepEqual(mounted, [], '失败 provider 的部分提供对兄弟不可见——consumer 未被挂载')
  const snap = ctx.governanceSnapshot()
  assert.deepEqual(snap.services, [], '服务未发布')
  assert.deepEqual(snap.plugins.map((p) => `${p.name}:${p.state}`), ['consumer:PENDING', 'db:FAILED'])
  assert.deepEqual(snap.pending, ['consumer'])
  // 同名重注册一个好 provider → PENDING consumer 解锁
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', { ok: true }); c.effect(() => () => {}, 'db-teardown') } })
  assert.deepEqual(mounted, ['consumer'])
  assert.deepEqual(ctx.governanceSnapshot().plugins.map((p) => `${p.name}:${p.state}`), ['consumer:ACTIVE', 'db:ACTIVE'])
})

test('CD-5-4 延迟发布：apply 期间 provide 只对本 fiber 可见，apply 成功返回后才对兄弟发布（且是完整的一组）', () => {
  const ctx = new Context()
  const seen: unknown[] = []
  ctx.plugin({ name: 'consumer', inject: ['a', 'b'], apply: (c) => { seen.push(c.get('a'), c.get('b')) } }) // PENDING
  ctx.plugin({
    name: 'p', apply: (c) => {
      c.provide('a', 1)
      assert.throws(() => ctx.get('a'), /not provided/, 'apply 期间未发布——根作用域读不到')
      assert.equal(c.get('a'), 1, '自己暂存中的服务对自己可见')
      seen.push('p-apply-mid') // consumer 此刻尚未挂载
      c.provide('b', 2)
    },
  })
  assert.deepEqual(seen, ['p-apply-mid', 1, 2], 'consumer 在 a、b 都发布后才挂载，并看到完整的一组')
  assert.equal(ctx.get('a'), 1)
  assert.equal(ctx.get('b'), 2)
})

test('CD-5-5 apply 内重复 provide（撞已发布 / 撞自己暂存）：当场显式报错带冲突链，fiber 落 FAILED，不泄漏进服务表', () => {
  const ctx = new Context()
  ctx.plugin({ name: 'owner', apply: (c) => c.provide('a', 1) })
  let roll = 0
  assert.throws(() => ctx.plugin({ name: 'dup', apply: (c) => { c.effect(() => () => { roll++ }, 't'); c.provide('a', 2) } }), /service "a" already provided by "owner" \(conflict chain: dup\)/)
  assert.equal(roll, 1, '失败前注册的 effect 已回卷')
  assert.equal(stateOf(ctx, 'dup'), 'FAILED')
  assert.equal(ctx.get('a'), 1, 'owner 的服务未被覆盖')
  assert.throws(() => ctx.plugin({ name: 'self', apply: (c) => { c.provide('s', 1); c.provide('s', 2) } }), /service "s" already provided by "self" \(conflict chain: self\)/)
  assert.equal(stateOf(ctx, 'self'), 'FAILED')
  assert.deepEqual(ctx.governanceSnapshot().services.map((s) => s.name), ['a'], '暂存服务随失败丢弃')
})

test('CD-5-6 卸载后撤销本 fiber 提供的服务（回卷完成后才撤；根作用域提供的不撤），服务名可被重新提供', async () => {
  const ctx = new Context()
  const events: string[] = []
  ctx.plugin({
    name: 'db', apply: (c) => {
      c.provide('dbConn', { v: 1 })
      c.effect(() => () => { events.push(`teardown sees dbConn in table: ${ctx.governanceSnapshot().services.some((s) => s.name === 'dbConn')}`) }, 'db-teardown')
    },
  })
  ctx.provide('rootSvc', 0)
  await ctx.unload('db')
  assert.deepEqual(events, ['teardown sees dbConn in table: true'], '提交视图保留到逆跑完')
  assert.deepEqual(ctx.governanceSnapshot().services, [{ name: 'rootSvc', provider: '<root>' }])
  assert.deepEqual(ctx.governanceSnapshot().plugins[0]!.provides, [])
  ctx.plugin({ name: 'db2', apply: (c) => c.provide('dbConn', { v: 2 }) })
  assert.equal((ctx.get('dbConn') as { v: number }).v, 2, '已卸载 provider 不再占着服务名')
})

test('CD-5-7 CD-1 totality 校验失败同样走失败语义：回卷 + FAILED + 可重注册', () => {
  const ctx = new Context()
  let roll = 0
  assert.throws(() => ctx.plugin({ name: 'p', provides: ['a', 'b'], apply: (c) => { c.effect(() => () => { roll++ }, 't'); c.provide('a', 1) } }), /totality on provision/)
  assert.equal(roll, 1)
  assert.equal(stateOf(ctx, 'p'), 'FAILED')
  assert.deepEqual(ctx.governanceSnapshot().services, [], '声明不全的提供不外溢')
  ctx.plugin({ name: 'p', provides: ['a'], apply: (c) => c.provide('a', 1) })
  assert.equal(stateOf(ctx, 'p'), 'ACTIVE')
})

test('CD-5-8 回卷自身也抛错（双重故障）：原始错误与回卷错误都报——AggregateError，原始错误居首、message 保留', () => {
  const ctx = new Context()
  assert.throws(
    () => ctx.plugin({ name: 'x', apply: (c) => { c.effect(() => () => { throw new Error('rollback-boom') }, 't'); throw new Error('apply-boom') } }),
    (e: unknown) => e instanceof AggregateError && (e as AggregateError).errors.length === 2
      && ((e as AggregateError).errors[0] as Error).message === 'apply-boom'
      && ((e as AggregateError).errors[1] as Error).message === 'rollback-boom'
      && e.message === 'apply-boom',
  )
  assert.equal(stateOf(ctx, 'x'), 'FAILED')
})

test('CD-5-9 unload PENDING / FAILED fiber：落 DISPOSED 并摘出 PENDING 队列，之后依赖就绪也不会被误挂载；未知名返回空报告', async () => {
  const ctx = new Context()
  let applied = 0
  ctx.plugin({ name: 'waiter', inject: ['late'], apply: () => { applied++ } })
  assert.deepEqual(ctx.governanceSnapshot().pending, ['waiter'])
  assert.deepEqual((await ctx.unload('waiter')).unloaded, ['waiter'])
  assert.equal(stateOf(ctx, 'waiter'), 'DISPOSED')
  assert.deepEqual(ctx.governanceSnapshot().pending, [])
  ctx.provide('late', 1)
  assert.equal(applied, 0, '已卸载的 PENDING fiber 不被重新挂载')
  assert.throws(() => ctx.plugin({ name: 'f', apply: () => { throw new Error('boom') } }), /boom/)
  assert.deepEqual((await ctx.unload('f')).unloaded, ['f'])
  assert.equal(stateOf(ctx, 'f'), 'DISPOSED')
  assert.deepEqual(await ctx.unload('nobody'), { unloaded: [], order: [], errors: [] })
})

// ==================== CD-6 依赖图补全（方案甲：运行时依赖登记） ====================

test('CD-6-1 consumer 不声明 inject 直接读 provider（T-8）：strict-topo 下 teardown 读到未撤销的 provider', async () => {
  const db = { closed: false }
  const seen: boolean[] = []
  const ctx = new Context()
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', db); c.effect(() => () => { db.closed = true }, 'db-teardown') } })
  ctx.plugin({
    name: 'cache', apply: (c) => { // 注意：没有 inject
      const conn = c.get('dbConn') as { closed: boolean }
      c.effect(() => async () => { await sleep(15); seen.push(conn.closed) }, 'cache-teardown')
    },
  })
  const report = await ctx.disposeRuntime() // 默认 strict-topo
  assert.deepEqual(seen, [false])
  assert.deepEqual(report.order, ['cache', 'db'], '运行时边进拓扑：consumer 层先于 provider')
})

test('CD-6-2 运行时边与声明边取并集：声明边照旧、运行时边补上，report.order 体现声明 ∪ 运行时', async () => {
  const ctx = new Context()
  ctx.plugin({ name: 'db', apply: (c) => c.provide('dbConn', {}) })
  ctx.plugin({ name: 'cache', inject: ['dbConn'], apply: (c) => { c.get('dbConn') } }) // 声明边 + 运行时边（同一条）
  ctx.plugin({ name: 'api', apply: (c) => { c.get('dbConn') } }) // 仅运行时边
  const report = await ctx.disposeRuntime({ order: 'strict-topo' })
  assert.deepEqual(report.order, ['cache', 'api', 'db'])
})

test('CD-6-3 运行时边参与环检测：声明边与运行时边合围成环 = 显式报错（此前漏声明时静默放过）', async () => {
  const ctx = new Context()
  ctx.plugin({ name: 'B', inject: ['aSvc'], apply: (c) => c.provide('bSvc', {}) }) // PENDING
  ctx.provide('aSvc', 1, 'A') // B 解锁并挂载
  ctx.plugin({ name: 'A', apply: (c) => { c.get('bSvc') } }) // 运行时边 A→B；声明边 B→A
  await assert.rejects(() => ctx.disposeRuntime(), /dependency cycle/)
})

// ==================== CD-7 concurrent 模式语义修正 ====================

test('CD-7-1 concurrent 模式 fiber 内逆序串行（T-1）：越晚注册越慢的异步 disposer，完成序 = 注册逆序', async () => {
  const ctx = new Context()
  const start: string[] = []
  const end: string[] = []
  ctx.plugin({
    name: 'p', apply: (c) => {
      for (const l of ['e1', 'e2', 'e3']) {
        c.effect(() => async () => { start.push(l); await sleep(l === 'e3' ? 30 : 5); end.push(l) }, l)
      }
    },
  })
  await ctx.disposeRuntime({ order: 'concurrent' })
  assert.deepEqual(start, ['e3', 'e2', 'e1'])
  assert.deepEqual(end, ['e3', 'e2', 'e1'])
})

test('CD-7-2 concurrent 模式依赖者排空守卫（T-6）：consumer teardown 中途仍能用到 provider 服务', async () => {
  const db = { closed: false }
  const seen: boolean[] = []
  const ctx = new Context()
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', db); c.effect(() => () => { db.closed = true }, 'db-teardown') } })
  ctx.plugin({
    name: 'cache', inject: ['dbConn'], apply: (c) => {
      const conn = c.get('dbConn') as { closed: boolean }
      c.effect(() => async () => { await sleep(15); seen.push(conn.closed) }, 'cache-teardown')
    },
  })
  const report = await ctx.disposeRuntime({ order: 'concurrent' })
  assert.deepEqual(seen, [false])
  assert.deepEqual(report.order, ['cache', 'db'])
})

test('CD-7-3 concurrent 仍是全并发：无依赖关系的 fiber 同时在途（守卫不把并发退化成串行）', { timeout: 5000 }, async () => {
  const ctx = new Context()
  const both = deferred()
  let started = 0
  for (const name of ['a', 'b']) {
    ctx.plugin({ name, apply: (c) => c.effect(() => async () => { if (++started === 2) both.resolve(); await both.promise }, `${name}-teardown`) })
  }
  const report = await ctx.disposeRuntime({ order: 'concurrent' })
  assert.equal(started, 2)
  assert.deepEqual([...report.unloaded].sort(), ['a', 'b'])
})

test('CD-7-4 守卫按链生效（db←cache←api）：provider 的 teardown 再快，也要等它的依赖者全部卸完', async () => {
  const ctx = new Context()
  const done: string[] = []
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', {}); c.effect(() => () => { done.push('db') }, 'db-teardown') } })
  ctx.plugin({ name: 'cache', inject: ['dbConn'], apply: (c) => { c.get('dbConn'); c.provide('cacheConn', {}); c.effect(() => async () => { await sleep(10); done.push('cache') }, 'cache-teardown') } })
  ctx.plugin({ name: 'api', inject: ['cacheConn'], apply: (c) => { c.get('cacheConn'); c.effect(() => async () => { await sleep(20); done.push('api') }, 'api-teardown') } })
  const report = await ctx.disposeRuntime({ order: 'concurrent' })
  assert.deepEqual(done, ['api', 'cache', 'db'])
  assert.deepEqual(report.order, ['api', 'cache', 'db'])
})

test('CD-7-5 守卫认运行时依赖边：未声明 inject 的 consumer 在 concurrent 下同样读到未撤销的 provider', async () => {
  const db = { closed: false }
  const seen: boolean[] = []
  const ctx = new Context()
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', db); c.effect(() => () => { db.closed = true }, 'db-teardown') } })
  ctx.plugin({ name: 'cache', apply: (c) => { // 没有 inject
    const conn = c.get('dbConn') as { closed: boolean }
    c.effect(() => async () => { await sleep(15); seen.push(conn.closed) }, 'cache-teardown')
  } })
  await ctx.disposeRuntime({ order: 'concurrent' })
  assert.deepEqual(seen, [false])
})

test('CD-7-6 concurrent 遇在途的依赖者：provider 等它卸完再撤（守卫跨调用成立）', async () => {
  const ctx = new Context()
  const gate = deferred()
  const done: string[] = []
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', {}); c.effect(() => () => { done.push('db') }, 'db-teardown') } })
  ctx.plugin({ name: 'cache', inject: ['dbConn'], apply: (c) => { c.get('dbConn'); c.effect(() => async () => { await gate.promise; done.push('cache') }, 'cache-teardown') } })
  void ctx.unload('cache') // cache 在途
  let returned = false
  const rt = ctx.disposeRuntime({ order: 'concurrent' }).then((r) => { returned = true; return r })
  await sleep(10)
  assert.equal(returned, false, 'provider 在等在途的依赖者')
  assert.deepEqual(done, [])
  gate.resolve()
  const report = await rt
  assert.deepEqual(done, ['cache', 'db'])
  assert.deepEqual(report.unloaded, ['db'])
})

// ==================== Q-CD4 顺序断言 A010004（仅 strict-topo） ====================

test('Q-CD4-1 strict-topo 正常卸载：顺序断言零触发（报告无 A010004）', async () => {
  const ctx = new Context()
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', {}); c.effect(() => () => {}, 'db-teardown') } })
  ctx.plugin({ name: 'cache', inject: ['dbConn'], apply: (c) => { c.get('dbConn'); c.effect(() => () => {}, 'cache-teardown') } })
  const report = await ctx.disposeRuntime()
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.order, ['cache', 'db'])
})

test('Q-CD4-2 顺序断言失败可检出（模拟依赖者状态被篡改）：违规 fiber 的卸载中止、保持 ACTIVE、留痕 report.errors', async () => {
  const ctx = new Context()
  let dbTeardownRan = false
  ctx.plugin({ name: 'cache', inject: ['dbConn'], apply: (c) => { c.get('dbConn'); c.effect(() => () => {}, 'cache-teardown') } })
  // q 与 db 同层且先注册 → 同层并发时 q 的同步 disposer 先于 db 的断言执行：在此篡改 cache 状态
  ctx.plugin({ name: 'q', apply: (c) => c.effect(() => () => { (ctx as any).fibers.get('cache').state = 'ACTIVE' }, 'q1') })
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', {}); c.effect(() => () => { dbTeardownRan = true }, 'db-teardown') } })
  const report = await ctx.disposeRuntime()
  assert.equal(dbTeardownRan, false, '违规 fiber 的 disposer 未执行（中止）')
  assert.equal(stateOf(ctx, 'db'), 'ACTIVE', '保持 ACTIVE（未 DISPOSED）')
  assert.equal(ctx.governanceSnapshot().plugins.find((p) => p.name === 'db')!.effects, 1, '回卷清单原样保留')
  assert.ok(!report.unloaded.includes('db') && !report.order.includes('db'))
  assert.deepEqual([...report.unloaded].sort(), ['cache', 'q'])
  assert.equal(report.errors.length, 1)
  assert.equal(report.errors[0]!.plugin, 'db')
  assert.equal(report.errors[0]!.label, '<unload-order>')
  assert.match((report.errors[0]!.error as Error).message, /^CAR-E-UNLOAD-ORDER: strict-topo 顺序断言违规——plugin "db" 的依赖者 \[cache\] 未先于它完成卸载，已中止其卸载（A010004）$/)
})

test('Q-CD4-3 strict-topo 遇在途的依赖者：先等它卸完再撤 provider（屏障跨调用成立，不触发断言）', async () => {
  const ctx = new Context()
  const gate = deferred()
  const events: string[] = []
  ctx.plugin({ name: 'db', apply: (c) => { c.provide('dbConn', {}); c.effect(() => () => { events.push(`db teardown sees cache ${stateOf(ctx, 'cache')}`) }, 'db-teardown') } })
  ctx.plugin({ name: 'cache', inject: ['dbConn'], apply: (c) => { c.get('dbConn'); c.effect(() => async () => { await gate.promise; events.push('cache done') }, 'cache-teardown') } })
  void ctx.unload('cache') // cache 在途
  const rt = ctx.disposeRuntime()
  await sleep(10)
  assert.deepEqual(events, [], 'provider 未先撤')
  gate.resolve()
  const report = await rt
  assert.deepEqual(events, ['cache done', 'db teardown sees cache DISPOSED'])
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.unloaded, ['db'])
})
