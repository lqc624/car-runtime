/**
 * 1.17-K4 · 闸门熔断 G8/G9 + 档位矩阵 G10（S60）：D-50（V2-a / V3 = 3/2）
 *
 * 覆盖（设计 §5.4 / §7 AC-5/6）：
 *  - G8 拒绝累计熔断：confirm 下同 turn denies 累计 ≥3 → blocked + meta.gate='denyBreaker'
 *    （denies turn 级跨 batch 累计）；未到阈值继续跑完；显式 0 = 关。
 *  - V2-a：blockOnDeny 缺省随档位——readonly 单次拒绝立即收口（F13 产出点，无 gate 键）；
 *    显式 blockOnDeny=false 可覆盖；显式 true 在 confirm 下同 F13 语义不漂移。
 *  - G9 重复失败熔断（缺省 2）：同签名连击后第 3 次同工具不再派发（run 调用数 = 2），
 *    no-dispatch 成对落链（error='repeated-identical-failure: breaker tripped (no dispatch)'）
 *    + blocked + gate='repeatFailureBreaker' + signature；时间戳/长 hex 归一后仍同签名；
 *    异签名放行（探索合法）；成功派发重置连击；unknown tool 同为失败面。
 *  - G9 · 1.30.1：预检须同工具**且同参数**（argsSignature：键序无关 + 空白折叠）——同签名连击后换参数 =
 *    放行（子 Agent 改对路径的重试不再被拦）；换键序 / 多空格仍判同参数；换参数后连击照常推进。
 *  - G10 矩阵单一事实表：readonly/confirm/full × readonly 类/write 类 × 被拒后 × 收口。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTurn, type ModelStep, type ToolDef } from '../src/loop/stop.ts'
import { SessionLog } from '../src/session/log.ts'

const writeTool = (run?: ToolDef['run']): ToolDef =>
  ({ declaredSideEffect: 'write', run: run ?? (async () => 'wrote') })
const readTool = (run?: ToolDef['run']): ToolDef =>
  ({ declaredSideEffect: 'readonly', run: run ?? (async () => 'read-ok') })

/** 模型脚本：按序吐 toolUse 批（每批一调用），脚本尽 = stop */
function scripted(steps: Array<{ tool: string } | { text: string }>) {
  let i = 0
  return async (): Promise<ModelStep> => {
    const s = steps[i++] ?? { text: 'done' }
    if ('tool' in s) return { stopReason: 'toolUse', toolCalls: [{ id: 'c' + i, tool: s.tool, args: {} }] }
    return { stopReason: 'stop', text: s.text }
  }
}

const turnEndMeta = (log: SessionLog): Record<string, unknown> =>
  (log.events.find(e => e.kind === 'turnEnd') as unknown as { meta: Record<string, unknown> }).meta

// ==================== G8：拒绝累计熔断 ====================

test('S60/G8: confirm 下 denies 累计 ≥3 → blocked + gate=denyBreaker（跨 batch 累计）', async () => {
  const log = new SessionLog()
  const r = await runTurn({
    log, turnId: 'T', tools: new Map([['w', writeTool()]]),
    model: scripted([{ tool: 'w' }, { tool: 'w' }, { tool: 'w' }, { tool: 'w' }, { text: 'end' }]),
    preset: { mode: 'confirm' }, // authorize 缺省 = 全拒；blockOnDeny 缺省 false（confirm）
  })
  assert.equal(r.reason, 'blocked', '第 3 次拒绝后 G8 熔断（第 4 批不再发出）')
  assert.equal(r.steps, 3)
  const meta = turnEndMeta(log)
  assert.equal(meta['reason'], 'blocked')
  assert.equal(meta['denies'], 3, 'denies = turn 级累计（跨 3 批各 1）')
  assert.equal(meta['gate'], 'denyBreaker')
})

test('S60/G8: 阈值未到继续跑完（denyBreaker=5）+ 显式 0 = 关', async () => {
  for (const denyBreaker of [5, 0]) {
    const log = new SessionLog()
    const r = await runTurn({
      log, turnId: 'T', tools: new Map([['w', writeTool()]]),
      model: scripted([{ tool: 'w' }, { tool: 'w' }, { tool: 'w' }, { text: 'end' }]),
      preset: { mode: 'confirm', denyBreaker },
    })
    assert.equal(r.reason, 'completed', `denyBreaker=${denyBreaker} = 不熔断（3 次拒绝未达/关闭）`)
    assert.equal(turnEndMeta(log)['gate'], undefined, '无 gate 键')
  }
})

// ==================== V2-a：blockOnDeny 缺省随档位 ====================

test('S60/V2a: readonly 单次拒绝立即收口（F13 产出点无 gate）；显式 false 覆盖走 G8；显式 true 语义不漂移', async () => {
  // readonly 缺省：单拒即收口
  let log = new SessionLog()
  let r = await runTurn({
    log, turnId: 'T', tools: new Map([['w', writeTool()]]),
    model: scripted([{ tool: 'w' }, { tool: 'w' }, { text: 'end' }]),
    preset: { mode: 'readonly' },
  })
  assert.equal(r.reason, 'blocked', 'readonly 拒绝即收口（V2-a 缺省）')
  assert.equal(r.steps, 1)
  assert.equal(turnEndMeta(log)['denies'], 1)
  assert.equal(turnEndMeta(log)['gate'], undefined, 'F13 产出点不带 gate（既有事件形态不漂移）')
  // 显式 false 覆盖：走 G8 累计路径（3 次熔断）
  log = new SessionLog()
  r = await runTurn({
    log, turnId: 'T', tools: new Map([['w', writeTool()]]),
    model: scripted([{ tool: 'w' }, { tool: 'w' }, { tool: 'w' }, { text: 'end' }]),
    preset: { mode: 'readonly', blockOnDeny: false },
  })
  assert.equal(r.reason, 'blocked')
  assert.equal(turnEndMeta(log)['gate'], 'denyBreaker', '显式 false 覆盖后由 G8 兜底')
  // confirm + 显式 true：F13 单次收口语义保持
  log = new SessionLog()
  r = await runTurn({
    log, turnId: 'T', tools: new Map([['w', writeTool()]]),
    model: scripted([{ tool: 'w' }, { text: 'end' }]),
    preset: { mode: 'confirm', blockOnDeny: true },
  })
  assert.equal(r.reason, 'blocked')
  assert.equal(turnEndMeta(log)['denies'], 1, 'G6 单次拒绝即收口（显式 true 不漂移）')
})

// ==================== G9：重复失败熔断 ====================

test('S60/G9: 同签名连击 2 后第 3 次同工具不派发 + no-dispatch 成对落链 + blocked（时间戳归一）', async () => {
  const log = new SessionLog()
  let calls = 0
  const boom = (): never => {
    calls++
    // 时间戳逐次不同——归一化后签名必须相同（去 <ts> 面）
    throw new Error(`boom at 2026-10-24T10:00:00.00${calls}Z ref=deadbeefdeadbeef`)
  }
  const r = await runTurn({
    log, turnId: 'T', tools: new Map([['f', readTool(boom)]]),
    model: scripted([{ tool: 'f' }, { tool: 'f' }, { tool: 'f' }, { text: 'end' }]),
    // 缺省 repeatFailureBreaker=2：派发 2 次失败（连击 2），第 3 次预检拦截
  })
  assert.equal(r.reason, 'blocked')
  assert.equal(calls, 2, '第 3 次不再派发（run 调用数 = 2）')
  const toolCalls = log.events.filter(e => e.kind === 'toolCall')
  const toolResults = log.events.filter(e => e.kind === 'toolResult')
  assert.equal(toolCalls.length, 3, '3 次 toolCall 全落链')
  assert.equal(toolResults.length, 3, '3 次 toolResult 成对无缺口（含 no-dispatch 补记）')
  const third = toolResults[2] as unknown as { payload: { id: string; error: string; signature: string } }
  assert.equal(third.payload.error, 'repeated-identical-failure: breaker tripped (no dispatch)')
  assert.ok(third.payload.signature.startsWith('f:Error: boom at <ts>'), '签名带归一化错误串（<ts>/<id> 已替换）')
  assert.equal(third.payload.id, toolCalls[2]!.payload.id, 'no-dispatch toolResult 与 toolCall 成对（id 一致）')
  const meta = turnEndMeta(log)
  assert.equal(meta['gate'], 'repeatFailureBreaker')
  assert.ok(String(meta['signature']).startsWith('f:Error: boom at <ts>'), 'turnEnd 携签名供事后判定（误伤审计面）')
})

test('S60/G9: 异签名放行（探索合法）+ 成功派发重置连击', async () => {
  const log = new SessionLog()
  let i = 0
  const alternating = readTool(async () => {
    if (++i % 2 === 1) throw new Error(`err-kind-${Math.ceil(i / 2) % 2 === 1 ? 'A' : 'B'}`)
    return 'ok'
  })
  const r = await runTurn({
    log, turnId: 'T', tools: new Map([['f', alternating]]),
    model: scripted([{ tool: 'f' }, { tool: 'f' }, { tool: 'f' }, { tool: 'f' }, { text: 'end' }]),
  })
  assert.equal(r.reason, 'completed', '失败(A)/成功/失败(B)/成功——连击恒 1，不熔断')
  assert.equal(i, 4, '全部派发（无拦截）')
})

test('S60/G9: unknown tool 同为失败面——第 3 次叫错工具名被拦', async () => {
  const log = new SessionLog()
  const r = await runTurn({
    log, turnId: 'T', tools: new Map(),
    model: scripted([{ tool: 'nope' }, { tool: 'nope' }, { tool: 'nope' }, { text: 'end' }]),
  })
  assert.equal(r.reason, 'blocked')
  const results = log.events.filter(e => e.kind === 'toolResult') as unknown as Array<{ payload: { error?: string } }>
  assert.equal(results.length, 3)
  assert.equal(results[2]!.payload.error, 'repeated-identical-failure: breaker tripped (no dispatch)')
  assert.equal(turnEndMeta(log)['gate'], 'repeatFailureBreaker')
})

// ==================== G9 · 1.30.1：预检须同参数 ====================

/** 模型脚本（带参数）：参数签名用例——按序吐 toolUse 批（每批一调用），脚本尽 = stop */
function scriptedArgs(steps: Array<{ tool: string; args: Record<string, unknown> } | { text: string }>) {
  let i = 0
  return async (): Promise<ModelStep> => {
    const s = steps[i++] ?? { text: 'done' }
    if ('tool' in s) return { stopReason: 'toolUse', toolCalls: [{ id: 'c' + i, tool: s.tool, args: s.args }] }
    return { stopReason: 'stop', text: s.text }
  }
}

const noDispatch = (log: SessionLog): number =>
  log.events.filter(e => e.kind === 'toolResult').filter(e => (e.payload as { error?: string }).error === 'repeated-identical-failure: breaker tripped (no dispatch)').length

test('S60/G9（1.30.1）: 同签名连击后换参数 = 放行——同路径连败 2 次后改对路径的重试照常派发并成功', async () => {
  // 桌面长任务实战（2026-12-20）子链 monitorA 实录：fs_read spider-douyin/monitor.py ×2 ENOENT →
  // 改 fs_read monitor.py 被 no-dispatch 拦下，回合 blocked、整段调研报废
  const log = new SessionLog()
  const seen: string[] = []
  const fsRead = readTool(async (args) => {
    const path = (args as { path: string }).path
    seen.push(path)
    if (path !== 'monitor.py') throw new Error("ENOENT: no such file or directory, stat 'monitor.py'")
    return 'content'
  })
  const r = await runTurn({
    log, turnId: 'T', tools: new Map([['fs_read', fsRead]]),
    model: scriptedArgs([
      { tool: 'fs_read', args: { path: 'spider-douyin/monitor.py' } },
      { tool: 'fs_read', args: { path: 'spider-douyin/monitor.py' } },
      { tool: 'fs_read', args: { path: 'monitor.py' } },
      { text: 'end' },
    ]),
  })
  assert.equal(r.reason, 'completed', '改对路径的重试不再被熔断')
  assert.deepEqual(seen, ['spider-douyin/monitor.py', 'spider-douyin/monitor.py', 'monitor.py'], '3 次全部派发')
  assert.equal(turnEndMeta(log)['gate'], undefined, '无 gate 键')
})

test('S60/G9（1.30.1）: 参数签名键序无关 + 空白折叠——同一组参数换键序 / 多空格 / 嵌套与数组元素键序仍判同参数（照样熔断）', async () => {
  // 1.30.1 变异批增强：原序列是 A→B→B——第 3 次与第 2 次逐字相同，哪怕键序 / 空白 / 嵌套 / 数组完全不规范化也照样熔断
  // （变异 K09/K10/K11/K12/K14 存活）。改为 A→B→A 交替形态：只有规范化全成立，第 3 次才判同参数被拦。
  const log = new SessionLog()
  let calls = 0
  const boom = readTool(async () => { calls++; throw new Error('boom') })
  const r = await runTurn({
    log, turnId: 'T', tools: new Map([['f', boom]]),
    model: scriptedArgs([
      { tool: 'f', args: { a: 'x  y', b: 1, nested: { y: 1, x: 2 }, list: [{ b: 1, a: 2 }] } },
      { tool: 'f', args: { list: [{ a: 2, b: 1 }], nested: { x: 2, y: 1 }, b: 1, a: 'x y' } },
      { tool: 'f', args: { a: 'x  y', b: 1, nested: { y: 1, x: 2 }, list: [{ b: 1, a: 2 }] } },
      { text: 'end' },
    ]),
  })
  assert.equal(r.reason, 'blocked')
  assert.equal(calls, 2, '第 3 次（同参数：顶层/嵌套/数组键序互换 + 空白折叠后同一签名）不再派发')
  assert.equal(turnEndMeta(log)['gate'], 'repeatFailureBreaker')
})

test('S60/G9（1.30.1）: 换参数后连击照常推进——新参数这组再败到阈值同样被拦；同参数的基准形态不漂移', async () => {
  const log = new SessionLog()
  const seen: number[] = []
  const f = readTool(async (args) => { const p = (args as { p: number }).p; seen.push(p); throw new Error('same') })
  const r = await runTurn({
    log, turnId: 'T', tools: new Map([['f', f]]),
    model: scriptedArgs([
      { tool: 'f', args: { p: 1 } }, { tool: 'f', args: { p: 1 } }, // 连击 2
      { tool: 'f', args: { p: 2 } }, // 换参数 → 放行（连击 3，最近失败的参数 = p:2）
      { tool: 'f', args: { p: 2 } }, // 与最近一次失败同参数且连击达阈值 → 拦
      { text: 'end' },
    ]),
  })
  assert.equal(r.reason, 'blocked')
  assert.deepEqual(seen, [1, 1, 2], '第 4 次（同最近一次失败的参数）不再派发')
  assert.equal(noDispatch(log), 1)
  assert.equal(turnEndMeta(log)['gate'], 'repeatFailureBreaker')
})

test('S60/G9（1.30.1）: 成功派发重置连击与参数签名；unknown tool 换参数放行、同参数再败仍被拦', async () => {
  // 成功重置：p:1 ×2 败（连击 2）→ p:2 成功（重置）→ p:1 败 ×2（重新连击 2，都派发）→ 第 3 次拦
  let log = new SessionLog()
  let seen: number[] = []
  let r = await runTurn({
    log, turnId: 'T', tools: new Map([['f', readTool(async (args) => {
      const p = (args as { p: number }).p
      seen.push(p)
      if (p !== 2) throw new Error('same')
      return 'ok'
    })]]),
    model: scriptedArgs([
      { tool: 'f', args: { p: 1 } }, { tool: 'f', args: { p: 1 } },
      { tool: 'f', args: { p: 2 } },
      { tool: 'f', args: { p: 1 } }, { tool: 'f', args: { p: 1 } }, { tool: 'f', args: { p: 1 } },
      { text: 'end' },
    ]),
  })
  assert.equal(r.reason, 'blocked')
  assert.deepEqual(seen, [1, 1, 2, 1, 1], '成功后连击清零——其后 p:1 的前两次照常派发，第 3 次才拦')
  // unknown tool：同名同参数连错 2 次后换了参数 → 第 3 次仍放行（照常报 unknown tool，不是 no-dispatch）；
  // 新参数这组再败 1 次（连击 3）→ 第 4 次同参数（{a:2}）才被拦——推进点记的必须是调用真实参数，不是常量 {}
  // （1.30.1 变异批增强：变异 K08 把 unknown tool 推进点参数写成常量 {}，原 3 步序列测不出）
  log = new SessionLog()
  r = await runTurn({
    log, turnId: 'T', tools: new Map(),
    model: scriptedArgs([
      { tool: 'nope', args: { a: 1 } }, { tool: 'nope', args: { a: 1 } },
      { tool: 'nope', args: { a: 2 } }, { tool: 'nope', args: { a: 2 } },
      { text: 'end' },
    ]),
  })
  assert.equal(r.reason, 'blocked', '换参数的 unknown tool 第 3 次照常派发；新参数这一组再败到阈值 → 第 4 次同参数被拦')
  assert.equal(noDispatch(log), 1)
  const unknownResults = log.events.filter(e => e.kind === 'toolResult') as unknown as Array<{ payload: { error?: string } }>
  assert.ok(unknownResults[2]!.payload.error?.startsWith('unknown tool'), '第 3 次（换参数）照常派发为 unknown tool 错误')
  assert.equal(unknownResults[3]!.payload.error, 'repeated-identical-failure: breaker tripped (no dispatch)')
})

test('S60/G9（1.30.1）: 参数签名遇 null 值不退化——带 null 字段时换参数仍放行（canon 不得因 null 抛错落入常量兜底）', async () => {
  // 真实参数常带可选空字段（如 cursor: null）：canon 必须原样保留 null，而不是在 Object.keys(null) 抛错后
  // 被 catch 兜成 String(args) 常量签名——那会让整类调用退回只认工具名（变异 K13：去掉 v !== null 守卫）。
  const log = new SessionLog()
  const seen: string[] = []
  const f = readTool(async (args) => {
    const path = (args as { path: string }).path
    seen.push(path)
    if (path !== 'b.py') throw new Error('ENOENT')
    return 'ok'
  })
  const r = await runTurn({
    log, turnId: 'T', tools: new Map([['f', f]]),
    model: scriptedArgs([
      { tool: 'f', args: { path: 'a.py', cursor: null } },
      { tool: 'f', args: { path: 'a.py', cursor: null } },
      { tool: 'f', args: { path: 'b.py', cursor: null } },
      { text: 'end' },
    ]),
  })
  assert.equal(r.reason, 'completed', '带 null 值的参数换路径不被误熔断（canon 的 null 守卫）')
  assert.deepEqual(seen, ['a.py', 'a.py', 'b.py'], '3 次全部派发')
  assert.equal(turnEndMeta(log)['gate'], undefined, '无 gate 键')
})

// ==================== G10：档位矩阵单一事实表 ====================

test('S60/G10: 矩阵——readonly(写)拒+立即收口 / readonly(读)放行 / confirm(写)人审拒→交回(G8 兜底) / full(写)放行', async () => {
  // readonly × write：拒 + 立即收口（单次）
  let log = new SessionLog()
  let executed = false
  let r = await runTurn({
    log, turnId: 'T', tools: new Map([['w', writeTool(async () => { executed = true })]]),
    model: scripted([{ tool: 'w' }, { text: 'end' }]),
    preset: { mode: 'readonly' },
  })
  assert.equal(r.reason, 'blocked')
  assert.equal(executed, false, 'readonly 写类零执行')
  assert.equal(r.steps, 1, '单次收口（不在错误路上烧 token）')

  // readonly × readonly 类：放行
  log = new SessionLog()
  executed = false
  r = await runTurn({
    log, turnId: 'T', tools: new Map([['rr', readTool(async () => { executed = true })]]),
    model: scripted([{ tool: 'rr' }, { text: 'end' }]),
    preset: { mode: 'readonly' },
  })
  assert.equal(r.reason, 'completed')
  assert.equal(executed, true, 'readonly 只读类照常放行')

  // confirm × write 人审拒：交回模型 → G8 累计 3 次兜底收口
  log = new SessionLog()
  executed = false
  r = await runTurn({
    log, turnId: 'T', tools: new Map([['w', writeTool(async () => { executed = true })]]),
    model: scripted([{ tool: 'w' }, { tool: 'w' }, { tool: 'w' }, { text: 'end' }]),
    preset: { mode: 'confirm', authorize: async () => false },
  })
  assert.equal(r.reason, 'blocked')
  assert.equal(turnEndMeta(log)['gate'], 'denyBreaker', 'confirm 拒绝交回模型，累计 3 次熔断')
  assert.equal(executed, false)

  // full × write：整体旁路放行
  log = new SessionLog()
  executed = false
  r = await runTurn({
    log, turnId: 'T', tools: new Map([['w', writeTool(async () => { executed = true })]]),
    model: scripted([{ tool: 'w' }, { text: 'end' }]),
    preset: { mode: 'full' },
  })
  assert.equal(r.reason, 'completed')
  assert.equal(executed, true, 'full 写类放行')
})
