/**
 * s98 · Cordis CD-2（清单 C 组批一）：双模式对拍工具 = 独立性检测器（测试侧，零运行时改动）
 *
 * 依据 Thm 80：quiescent + total on provision 前提下，任意装卸历史的最终状态与调度无关。
 * 对同一份纯函数装配脚本分别以 strict-topo 与 concurrent 卸载，断言：
 *  ① 两次卸载后的 governanceSnapshot() 逐字段等价；
 *  ② 每次卸载后全部 fiber 为 DISPOSED、effects 为 0（回卷回到加载前的副作用面）；
 *  ③ 装配脚本注入的外部观察量（连接池关闭计数）终态一致。
 *
 * 口径注记（与提案稿的差异，如实）：稿②含「services 为空」，但当前 unload/disposeRuntime 只回卷
 * disposer、不清服务表（实测卸载后 services 仍在）——服务撤销属批二（CD-5 失败语义 / 服务面）范畴，
 * CD-2 零运行时改动，故本对拍断言「effects 归零 + DISPOSED + 双模式终态等价 + 外部观察量一致」，
 * 不断言 services 表清空。对拍不一致 ≠ 定理失效，而是某条前提对该组插件不成立（依赖声明不完整 / effect 不独立）。
 *
 * 无依赖插件组对拍即绿；T-6 那组（consumer 依赖 provider 服务）在批二 CD-6/CD-7 落码前为已知红，落码后转绿。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../src/kernel/context.ts'

interface Obs { closed: number }
/** 纯函数装配脚本：注册一组无依赖插件，每个插件一个 effect（disposer 累加外部关闭计数） */
function assembleIndependent(ctx: Context, obs: Obs, names: string[]): void {
  for (const name of names) {
    ctx.plugin({
      name,
      apply(c) {
        c.effect(() => () => { obs.closed++ }, name)
      },
    })
  }
}

async function confluence(names: string[]): Promise<void> {
  const obsA: Obs = { closed: 0 }
  const obsB: Obs = { closed: 0 }
  const a = new Context()
  const b = new Context()
  assembleIndependent(a, obsA, names)
  assembleIndependent(b, obsB, names)
  // 装配态先等价（同一脚本）
  assert.deepEqual(a.governanceSnapshot(), b.governanceSnapshot(), '装配态等价')
  await a.disposeRuntime({ order: 'strict-topo' })
  await b.disposeRuntime({ order: 'concurrent' })
  // ① 终态逐字段等价
  assert.deepEqual(a.governanceSnapshot(), b.governanceSnapshot(), '双模式卸载终态等价（Thm 80）')
  // ② 副作用面回到加载前：全部 DISPOSED + effects 0
  for (const snap of [a.governanceSnapshot(), b.governanceSnapshot()]) {
    assert.ok(snap.plugins.every((p) => p.state === 'DISPOSED'), '全部 fiber DISPOSED')
    assert.ok(snap.plugins.every((p) => p.effects === 0), 'effects 归零')
    assert.deepEqual(snap.pending, [], '无残留 PENDING')
  }
  // ③ 外部观察量终态一致
  assert.equal(obsA.closed, names.length)
  assert.equal(obsB.closed, names.length)
  assert.equal(obsA.closed, obsB.closed, '外部观察量终态一致')
}

test('CD-2-1 无依赖插件组：strict-topo 与 concurrent 终态等价 + 外部观察量一致', async () => {
  await confluence(['p1', 'p2', 'p3'])
})

test('CD-2-2 单插件组：对拍即绿（退化情形）', async () => {
  await confluence(['solo'])
})

test('CD-2-3 多 effect 插件组：fiber 内逆序回卷，双模式外部计数一致', async () => {
  const obsA: Obs = { closed: 0 }
  const obsB: Obs = { closed: 0 }
  const build = (ctx: Context, obs: Obs) => {
    for (const name of ['x', 'y']) {
      ctx.plugin({
        name,
        apply(c) {
          c.effect(() => () => { obs.closed++ }, `${name}-1`)
          c.effect(() => () => { obs.closed++ }, `${name}-2`)
        },
      })
    }
  }
  const a = new Context(); const b = new Context()
  build(a, obsA); build(b, obsB)
  await a.disposeRuntime({ order: 'strict-topo' })
  await b.disposeRuntime({ order: 'concurrent' })
  assert.deepEqual(a.governanceSnapshot(), b.governanceSnapshot())
  assert.equal(obsA.closed, 4)
  assert.equal(obsB.closed, 4)
})

test('CD-2-4 T-6 依赖组（consumer 读 provider 服务）：批二 CD-6/CD-7 落码前已知红', { skip: '批二 CD-6（运行时依赖边）/ CD-7（concurrent 排空守卫）落码后转绿——本轮批一不含批二' }, async () => {
  // 预留：provider P 提供 svc，consumer C inject svc 且 disposer 读 svc；concurrent 无排空守卫时
  // provider 可能先于 consumer 撤销 → 双模式终态/观察量不一致。CD-6/CD-7 落码后此用例转绿。
})