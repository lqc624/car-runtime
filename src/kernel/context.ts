/**
 * CAR 微内核骨架（F1 可逆注册+依赖注入 / F9 加载-运行两阶段 / ADR-002 双模式卸载）
 *
 * 设计口径（《系统设计》v1.1）：
 *  - 自研实现，范式借鉴 dsh/Cordis（inject 依赖推导、ctx.effect 可逆注册），代码不复用
 *  - 卸载双模式（ADR-002）：strict-topo = 消费者先于提供者逐层排空（依赖计数屏障）+ 顺序断言 A010004；
 *    concurrent = 跨 fiber 全并发 + 依赖者排空守卫（provider 等依赖者卸完再撤自己）。
 *    两模式 fiber 内一律注册逆序串行（确定性回卷）
 *  - 加载期错误必须显式（冲突链定位），禁止静默覆盖（US-7/N2）
 *  - 卸载纪律（Cordis 批二）：先停止提供（DISPOSING 起拒绝新 effect）、惯性（进行中的卸载只跑一次）、
 *    失败回到未激活（FAILED，可同名重注册）且不外溢（apply 期间的 provide 延迟到成功后才发布）。
 *    批二收尾两条同延到根作用域：disposeRuntime 在途只跑一次（并发调用同一 Promise）、在途期间根 effect 显式拒绝
 */
export type Disposer = () => void | Promise<void>
export interface PluginDef {
  name: string
  /** 声明所需服务依赖；加载顺序由依赖推导（缺依赖 = PENDING 等待，不手工编排） */
  inject?: string[]
  /**
   * 声明本插件提供的服务 key 集（totality on provision 的可检查形态，Cordis CD-1 / Def 76）。
   * mount() 在 apply() 返回后校验：声明的 key 必须全部已由本插件提供，缺一即加载期显式拒绝。
   * 未声明则不校验（既有用例行为不变）。
   */
  provides?: string[]
  apply(ctx: PluginContext): void | Promise<void>
}
export interface DisposeReport {
  unloaded: string[]
  /** 实际卸载顺序（strict-topo = 消费者→提供者；concurrent = 完成序；供治理视图审计，M2） */
  order: string[]
  errors: { plugin: string; label: string; error: unknown }[]
}
type FiberState = 'PENDING' | 'ACTIVE' | 'DISPOSING' | 'DISPOSED' | 'FAILED'
interface Fiber {
  name: string
  inject: string[]
  disposables: { label: string; disposer: Disposer }[]
  state: FiberState
  /** apply 期间的暂存服务（延迟发布）：apply 成功返回后才统一发布；失败即丢弃，不外溢 */
  staged?: Map<string, unknown>
  /** get() 实际读取过的服务 key（运行时依赖边，与 inject 声明边取并集进拓扑） */
  reads?: Set<string>
  /**
   * 本 fiber 那一次卸载（惯性）：在途时重复 unload 返回同一个 Promise；完成后保留作该次卸载的结果记录。
   * 开始回卷前先登记，同步 disposer 里重入也拿到同一个。
   */
  unloading?: Promise<DisposeReport>
}
/** 依赖图：Kahn 分层 + 反向邻接（顺序断言 / 排空守卫用） */
interface DepGraph {
  layers: string[][]
  all: string[]
  /** 依赖 name 的 fiber（声明边 ∪ 运行时边；ACTIVE 与在途 DISPOSING fiber） */
  dependentsOf(name: string): string[]
}

const DEP_CYCLE = 'CAR-E-DEPCYCLE'
/** 卸载进行中 / 已卸载 / 已失败的 fiber、以及整体卸载在途期间的根作用域，均已停止提供，新 effect 显式拒绝（§3.5.1 注册表 A010005） */
const KERNEL_UNLOADING = 'CAR-E-KERNEL-UNLOADING'
/** strict-topo 顺序断言违规（§3.5.1 注册表 A010004） */
const UNLOAD_ORDER = 'CAR-E-UNLOAD-ORDER'
/** 顺序断言留痕在 DisposeReport.errors 里的 label */
const ORDER_ASSERT_LABEL = '<unload-order>'

const emptyReport = (): DisposeReport => ({ unloaded: [], order: [], errors: [] })

export class Context {
  private fibers = new Map<string, Fiber>()
  private services = new Map<string, { impl: unknown; provider: string }>()
  private pending: string[] = []
  private defs = new Map<string, PluginDef>()
  /** 根作用域副作用登记（宿主 SDK 面，§3.2.M8 SDK 行）——与插件 fiber Effect 同纪律：body 即执行，disposer 入回卷清单 */
  private rootDisposables: { label: string; disposer: Disposer }[] = []
  /**
   * 在途的整体卸载（Context 级惯性）：disposeRuntime 进行中时并发调用返回同一个 Promise——
   * 各自按调用时刻的 ACTIVE 集分层会破坏跨调用的层序，根作用域 disposer 也没有 fiber 级惯性、会重复执行。
   * 开始回卷前先登记（同步 disposer 里重入也拿到同一个）；落定（成功或失败）即清空，之后的调用开新一轮
   * （回卷后可重注册，M8）。同时是根作用域「已停止提供」的标志：在途期间根 effect 显式拒绝。
   */
  private runtimeDisposal?: Promise<DisposeReport>

  /** 提供服务（根作用域 / 已发布路径）；重复 provide 同名服务 = 加载期显式报错（禁静默覆盖） */
  provide(name: string, impl: unknown, provider = '<root>'): void {
    if (this.services.has(name)) {
      throw new Error(`${DEP_CYCLE}: service "${name}" already provided by "${this.services.get(name)!.provider}" (conflict chain: ${provider})`)
    }
    this.services.set(name, { impl, provider })
    this.tryMountPending()
  }

  /** 读取服务（consumer 侧，仅限已 inject 的插件 apply 内） */
  get(name: string): unknown {
    const s = this.services.get(name)
    if (!s) throw new Error(`${DEP_CYCLE}: service "${name}" not provided (inject 声明缺失或 provider 未就绪)`)
    return s.impl
  }

  /**
   * 根作用域 Effect：宿主侧注册（RuntimeCore.registerLlmAdapter 等）入 disposeRuntime 回卷范围。
   * 与插件 fiber 同纪律（CD-3）：disposeRuntime 在途期间根作用域已停止提供，注册即抛 CAR-E-KERNEL-UNLOADING、
   * body 不执行——此前在途期间注册的会被本次回卷末尾的清空抹掉、永不回卷（静默丢失）。
   * 回卷落定后恢复可注册（回卷后可重注册——M8 registerLlmAdapter 契约），由下一次 disposeRuntime 回卷。
   */
  effect(body: () => Disposer | Disposer[], label = 'anonymous'): void {
    if (this.runtimeDisposal) {
      throw new Error(`${KERNEL_UNLOADING}: root context is DISPOSING — effect "${label}" rejected（A010005）`)
    }
    const res = body()
    const disposers = typeof res === 'function' ? [res] : [...res]
    for (const d of disposers) this.rootDisposables.push({ label, disposer: d as Disposer })
  }

  /** 注册插件：依赖就绪即挂载，否则进入 PENDING 队列 */
  plugin(def: PluginDef): void {
    const existing = this.fibers.get(def.name)
    if (existing) {
      // 失败回到未激活：FAILED fiber 允许同名重新注册；其余状态仍拒绝（禁静默覆盖）
      if (existing.state !== 'FAILED') {
        throw new Error(`${DEP_CYCLE}: plugin "${def.name}" already registered (duplicate registration is blocked)`)
      }
      this.fibers.delete(def.name)
    }
    const fiber: Fiber = { name: def.name, inject: def.inject ?? [], disposables: [], state: 'PENDING' }
    this.fibers.set(def.name, fiber)
    this.defs.set(def.name, def)
    if (fiber.inject.every(d => this.services.has(d))) this.mount(def, fiber)
    else this.pending.push(def.name)
  }

  private mount(def: PluginDef, fiber: Fiber): void {
    fiber.state = 'ACTIVE'
    const staged = new Map<string, unknown>()
    fiber.staged = staged
    const pluginCtx: PluginContext = {
      effect: (body: () => Disposer | Disposer[], label = 'anonymous') => {
        // 先停止提供：卸载进行中 / 已卸载 / 已失败 = 已停止提供，新 effect 显式拒绝（不再「放行后静默消失」）
        if (fiber.state !== 'ACTIVE') {
          throw new Error(`${KERNEL_UNLOADING}: plugin "${def.name}" is ${fiber.state} — effect "${label}" rejected（A010005）`)
        }
        const res = body()
        const disposers = typeof res === 'function' ? [res] : [...res]
        for (const d of disposers) fiber.disposables.push({ label, disposer: d as Disposer })
      },
      // 延迟发布：apply 期间的 provide 先入本 fiber 暂存区——失败 provider 的部分提供不对兄弟可见
      provide: (name: string, impl: unknown) => {
        const owner = staged.has(name) ? def.name : this.services.get(name)?.provider
        if (owner !== undefined) {
          throw new Error(`${DEP_CYCLE}: service "${name}" already provided by "${owner}" (conflict chain: ${def.name})`)
        }
        staged.set(name, impl)
      },
      // 读取即登记运行时依赖边；自己暂存中的服务对自己可见
      get: (name: string) => {
        (fiber.reads ??= new Set()).add(name)
        if (staged.has(name)) return staged.get(name)
        return this.get(name)
      },
      pluginName: def.name,
    }
    try {
      const ret = def.apply(pluginCtx)
      if (ret && typeof (ret as any).then === 'function') throw new Error(`${DEP_CYCLE}: async apply 不被 S1 骨架支持（启动期必须同步完成注册，异步初始化请走 effect）`)
      // totality on provision：声明的 provides 必须全部已提供且 provider 是本插件——缺一即加载期显式拒绝
      if (def.provides) {
        const missing = def.provides.filter(k => {
          if (staged.has(k)) return false
          const s = this.services.get(k)
          return !s || s.provider !== def.name
        })
        if (missing.length) {
          throw new Error(`${DEP_CYCLE}: plugin "${def.name}" declares provides [${def.provides.join(', ')}] but missing or not owned: [${missing.join(', ')}] (totality on provision)`)
        }
      }
    } catch (error) {
      // 失败回到未激活，且不外溢：回卷本 fiber 已注册的 disposer（逆序）、丢弃暂存服务、置 FAILED
      const rollbackErrors = this.failMount(fiber)
      // 回卷自身也失败 = 双重故障：两个都报，不吞任何一个（原始错误居首）
      if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], error instanceof Error ? error.message : String(error))
      throw error
    }
    // apply 成功：暂存服务统一发布（兄弟看到的是完整的一组），再解锁 PENDING 插件
    fiber.staged = undefined
    for (const [name, impl] of staged) this.services.set(name, { impl, provider: def.name })
    this.tryMountPending()
  }

  /** apply 失败的回卷：已注册 disposer 逆序执行、同步抛错逐项隔离收集；异步 disposer 的 rejection 不在此等待（fail-fast 上浮） */
  private failMount(fiber: Fiber): unknown[] {
    const rollbackErrors: unknown[] = []
    for (const { disposer } of [...fiber.disposables].reverse()) {
      try { void disposer() } catch (error) { rollbackErrors.push(error) }
    }
    fiber.disposables = []
    fiber.staged = undefined
    fiber.state = 'FAILED'
    return rollbackErrors
  }

  private tryMountPending(): void {
    let progressed = true
    while (progressed) {
      progressed = false
      for (let i = this.pending.length - 1; i >= 0; i--) {
        const name = this.pending[i]
        const fiber = this.fibers.get(name)
        const def = this.defs.get(name)
        // 已被 unload 的 PENDING fiber 由 unload 摘除；此处只挂载仍是 PENDING 的
        if (!fiber || !def || fiber.state !== 'PENDING') { this.pending.splice(i, 1); continue }
        if (fiber.inject.every(d => this.services.has(d))) {
          this.pending.splice(i, 1)
          this.mount(def, fiber)
          progressed = true
        }
      }
    }
  }

  /**
   * 卸载单个插件（回卷其全部副作用；fiber 内注册逆序）。
   * 惯性：进行中的卸载只跑一次——重复调用返回同一个 Promise；完成后同一 Promise 保留作结果记录。
   * 错误隔离：disposer 逐项捕获、跑完全部，结果沿 DisposeReport 形态返回（与 disposeRuntime 一致）。
   */
  unload(name: string): Promise<DisposeReport> {
    const fiber = this.fibers.get(name)
    if (!fiber) return Promise.resolve(emptyReport())
    if (fiber.unloading) return fiber.unloading
    // PENDING / FAILED 的 fiber 也走到底（DISPOSED）；PENDING 的摘出队列，避免之后被依赖就绪误挂载
    const i = this.pending.indexOf(name)
    if (i >= 0) this.pending.splice(i, 1)
    const report = emptyReport()
    fiber.state = 'DISPOSING'
    let settle!: (r: DisposeReport) => void
    let fail!: (e: unknown) => void
    fiber.unloading = new Promise<DisposeReport>((resolve, reject) => { settle = resolve; fail = reject })
    void this.disposeFiber(fiber, report).then(() => settle(report), fail)
    return fiber.unloading
  }

  /**
   * 运行时整体卸载（ADR-002 双模式）。惯性：返回时全部在途卸载确已完成；
   * Context 级惯性：进行中的整体卸载只跑一次——并发调用返回同一个 Promise（opts 以首次调用为准），
   * 落定后可再次调用开新一轮。disposer 内不得 await 它的返回（与自己互等），需要时只触发不等待。
   */
  disposeRuntime(opts: { order?: 'strict-topo' | 'concurrent' } = {}): Promise<DisposeReport> {
    if (this.runtimeDisposal) return this.runtimeDisposal
    let settle!: (r: DisposeReport) => void
    let fail!: (e: unknown) => void
    const inflight = new Promise<DisposeReport>((resolve, reject) => { settle = resolve; fail = reject })
    this.runtimeDisposal = inflight
    void this.runDisposeRuntime(opts).then(
      (report) => { this.runtimeDisposal = undefined; settle(report) },
      (error) => { this.runtimeDisposal = undefined; fail(error) },
    )
    return inflight
  }

  private async runDisposeRuntime(opts: { order?: 'strict-topo' | 'concurrent' }): Promise<DisposeReport> {
    const graph = this.topoOrder()
    const report = emptyReport()
    // 根作用域（宿主 SDK 注册面，§3.2.M8）先于插件回卷：创建序的逆 = 根最后建、最先撤
    for (const { label, disposer } of [...this.rootDisposables].reverse()) {
      try { await disposer() } catch (error) { report.errors.push({ plugin: '<root>', label, error }) }
    }
    this.rootDisposables = []
    if ((opts.order ?? 'strict-topo') === 'strict-topo') {
      // 逐层排空：Kahn 分层为 provider→consumer 方向，卸载需反转（消费者层先于提供者层）
      for (const layer of [...graph.layers].reverse()) {
        await Promise.all(layer.map(name => this.disposeStrict(name, graph, report)))
      }
    } else {
      await this.disposeConcurrent(graph, report)
    }
    // 回卷期间由 disposer 触发的单 fiber unload 也等到完成——调用返回时 fiber 确已卸载完
    await this.awaitInflight()
    return report
  }

  /** strict-topo 单 fiber：在途者等待 → 依赖者在途先等完 → 顺序断言 A010004 → 回卷 */
  private async disposeStrict(name: string, graph: DepGraph, report: DisposeReport): Promise<void> {
    const fiber = this.fibers.get(name)!
    if (fiber.unloading) { await fiber.unloading; return }
    if (fiber.state !== 'ACTIVE') return
    // 依赖者若正在卸载（另一路径触发）先等它卸完——屏障跨调用成立
    for (const d of graph.dependentsOf(name)) {
      const df = this.fibers.get(d)!
      if (df.state === 'DISPOSING' && df.unloading) await df.unloading
    }
    const violators = graph.dependentsOf(name).filter(d => this.fibers.get(d)!.state !== 'DISPOSED')
    if (violators.length) {
      // 顺序断言违规：中止本 fiber 的卸载（保持 ACTIVE、不列入 unloaded / order），留痕于 report.errors
      report.errors.push({ plugin: name, label: ORDER_ASSERT_LABEL, error: new Error(`${UNLOAD_ORDER}: strict-topo 顺序断言违规——plugin "${name}" 的依赖者 [${violators.join(', ')}] 未先于它完成卸载，已中止其卸载（A010004）`) })
      return
    }
    fiber.state = 'DISPOSING'
    let settle!: (r: DisposeReport) => void
    fiber.unloading = new Promise<DisposeReport>((resolve) => { settle = resolve })
    try { await this.disposeFiber(fiber, report) } finally { settle(report) }
  }

  /**
   * concurrent：全部 fiber 先置 DISPOSING（停止提供），彼此无依赖关系的 fiber 并发回卷；
   * provider 等它的依赖者（声明边 ∪ 运行时边）卸载完成后才撤自己。
   * 已知边界：consumer 的 disposer 若 await provider 的卸载，会与守卫互等——teardown 不得等待依赖者的卸载。
   */
  private async disposeConcurrent(graph: DepGraph, report: DisposeReport): Promise<void> {
    const gates = new Map<string, (r: DisposeReport) => void>()
    const foreign: Promise<unknown>[] = []
    const mine: string[] = []
    // 先全部登记在途 Promise（两遍：守卫要能等到同批次里排在自己后面的依赖者）
    for (const name of graph.all) {
      const fiber = this.fibers.get(name)!
      if (fiber.unloading) { foreign.push(fiber.unloading); continue }
      if (fiber.state !== 'ACTIVE') continue
      fiber.state = 'DISPOSING'
      let settle!: (r: DisposeReport) => void
      fiber.unloading = new Promise<DisposeReport>((resolve) => { settle = resolve })
      gates.set(name, settle)
      mine.push(name)
    }
    await Promise.all([
      ...foreign.map(p => p.then(() => undefined)),
      ...mine.map(name => (async () => {
        const fiber = this.fibers.get(name)!
        try {
          await Promise.all(graph.dependentsOf(name).map(d => this.fibers.get(d)!.unloading ?? Promise.resolve()))
          await this.disposeFiber(fiber, report)
        } finally { gates.get(name)!(report) }
      })()),
    ])
  }

  /** 等全部在途（DISPOSING）fiber 的卸载完成；回卷期间新触发的也一并等 */
  private async awaitInflight(): Promise<void> {
    for (;;) {
      const inflight = [...this.fibers.values()].filter(f => f.state === 'DISPOSING' && f.unloading).map(f => f.unloading!)
      if (!inflight.length) return
      await Promise.all(inflight)
    }
  }

  /**
   * fiber 级回卷（unload / strict-topo / concurrent 三条路径共用）：fiber 内注册逆序串行；
   * disposer 逐项错误隔离（一个抛错不阻断后续）；回卷完成后才撤销本 fiber 提供的服务
   * （提交视图保留到逆跑完；根作用域提供的服务不撤）。
   */
  private async disposeFiber(fiber: Fiber, report: DisposeReport): Promise<void> {
    for (const { label, disposer } of [...fiber.disposables].reverse()) {
      try { await disposer() } catch (error) { report.errors.push({ plugin: fiber.name, label, error }) }
    }
    fiber.disposables = []
    for (const [name, s] of this.services) if (s.provider === fiber.name) this.services.delete(name)
    fiber.state = 'DISPOSED'
    report.unloaded.push(fiber.name)
    report.order.push(fiber.name)
  }

  /** 治理视图（F14）：装配配置树快照（插件/依赖/服务/副作用计数/状态）——只读，不改运行时 */
  governanceSnapshot() {
    return {
      plugins: [...this.fibers.values()].map(f => ({
        name: f.name,
        inject: [...f.inject],
        state: f.state,
        effects: f.disposables.length,
        effectLabels: f.disposables.map(d => d.label),
        provides: [...this.services.entries()].filter(([, s]) => s.provider === f.name).map(([n]) => n),
      })),
      services: [...this.services.entries()].map(([name, s]) => ({ name, provider: s.provider })),
      pending: [...this.pending],
    }
  }

  /**
   * 依赖图拓扑分层（Kahn 分层；环 = 加载期显式报错）。
   * 依赖边 = inject 声明边 ∪ get() 运行时读取边：只认声明边时，漏声明仍能加载成功的 consumer
   * （恰好在 provider 之后注册）在默认模式下也读不到未撤销的 provider。
   */
  private topoOrder(): DepGraph {
    const active = [...this.fibers.values()].filter(f => f.state === 'ACTIVE')
    // 在途（DISPOSING）fiber 不参与分层，但保留其依赖边：守卫 / 顺序断言要能看到另一路径触发的在途依赖者
    const scope = [...this.fibers.values()].filter(f => f.state === 'ACTIVE' || f.state === 'DISPOSING')
    const depsOf = new Map<string, Set<string>>() // name -> 依赖的 provider 集合
    const dependents = new Map<string, Set<string>>() // provider -> 依赖它的 fiber 集合
    for (const f of scope) { depsOf.set(f.name, new Set()); dependents.set(f.name, new Set()) }
    for (const f of scope) {
      for (const d of new Set([...f.inject, ...(f.reads ?? [])])) {
        const s = this.services.get(d)
        if (s && s.provider !== '<root>' && depsOf.has(s.provider) && s.provider !== f.name) {
          depsOf.get(f.name)!.add(s.provider)
          dependents.get(s.provider)!.add(f.name)
        }
      }
    }
    // Kahn 分层只对 ACTIVE fiber，边只认 ACTIVE provider（在途 provider 不在本次批次内）；
    // 复制集合：分层会从剩余集合里删边，不得改动上面的依赖图
    const remaining = new Map<string, Set<string>>()
    for (const f of active) {
      remaining.set(f.name, new Set([...depsOf.get(f.name)!].filter(p => this.fibers.get(p)!.state === 'ACTIVE')))
    }
    const layers: string[][] = []
    while (remaining.size) {
      const layer = [...remaining.entries()].filter(([, deps]) => deps.size === 0).map(([n]) => n)
      if (!layer.length) throw new Error(`${DEP_CYCLE}: dependency cycle among [${[...remaining.keys()].join(', ')}]`)
      layers.push(layer)
      for (const n of layer) remaining.delete(n)
      for (const deps of remaining.values()) {
        for (const n of layer) deps.delete(n)
      }
    }
    return { layers, all: layers.flat(), dependentsOf: name => [...(dependents.get(name) ?? [])] }
  }
}

/** 插件作用域上下文（effect 注册绑定到插件 fiber —— POC-2 实证的约束：不得透传根 ctx） */
export interface PluginContext {
  pluginName: string
  /**
   * 可逆注册：body 返回 disposer 或 disposer 数组；卸载时按注册逆序回卷。
   * 仅 ACTIVE 期可注册：卸载进行中 / 已卸载 / 已失败的 fiber 已停止提供，调用即抛 CAR-E-KERNEL-UNLOADING。
   */
  effect(body: () => Disposer | Disposer[], label?: string): void
  /** 提供服务；apply 期间先暂存，apply 成功返回后才发布 */
  provide(name: string, impl: unknown): void
  /** 读取服务；读取即登记为该服务的运行时依赖者（卸载时排在本插件之后撤） */
  get(name: string): unknown
}
