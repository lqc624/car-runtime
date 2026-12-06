/**
 * S-01（2026-12-04 内核与桌面端会话交互复核）：停止 × 授权边界。
 *
 * 旧形态（复现实锤）：授权等待返回（含已批准）后无二次取消检查，直接派发——
 * abort-then-approve 探针 `reason=aborted` 且 `fileExists=true`（副作用与用户停止意图相反）。
 * 新形态：authorize 返回后、决策留痕与派发前二次检查 signal.aborted → 补成对
 * aborted-before-dispatch 结果（toolCall 已在链，日志无缺口），零派发零副作用；
 * 取消 ≠ 拒绝（denies 不计——blockOnDeny 不得把停止记成 blocked）。
 * S-02 配套：decideByUser 超时竞速落定后迟到批准不翻转决策（单 commit），计时器即清。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTurn, type ModelStep, type ToolDef } from '../src/loop/stop.ts'
import { AuthzService } from '../src/authz/authz.ts'
import { SessionLog } from '../src/session/log.ts'

function writeTool(ran: { n: number }): ToolDef {
  return {
    declaredSideEffect: 'write',
    run: async () => { ran.n++; return 'wrote' },
  }
}

test('S-01: 停止先于批准返回 → 批准不派发（aborted-before-dispatch 成对，零副作用）', async () => {
  const log = new SessionLog('s87')
  const ran = { n: 0 }
  const signal = { aborted: false }
  let resolveAuthz!: (v: boolean) => void
  const model = async (): Promise<ModelStep> => ({
    stopReason: 'toolUse',
    toolCalls: [{ id: 'c1', tool: 'fs_write', args: {} }],
  })
  const runP = runTurn({
    log, turnId: 'T1', model,
    tools: new Map([['fs_write', writeTool(ran)]]),
    preset: { mode: 'confirm', authorize: () => new Promise<boolean>((resolve) => { resolveAuthz = resolve }) },
    signal,
  })
  await new Promise((r) => setTimeout(r, 10))
  // 授权等待挂起期间停止（宿主 abortTurn 形态：置旗标 + 终结等待卡），批准迟到返回
  signal.aborted = true
  resolveAuthz(true)
  const result = await runP
  assert.equal(result.reason, 'aborted')
  assert.equal(ran.n, 0, '停止后批准不得派发（abort-then-approve 复现反转：零副作用）')
  const call = log.events.find((e) => e.kind === 'toolCall')
  const res = log.events.find((e) => e.kind === 'toolResult')
  assert.ok(call && res, 'toolCall/toolResult 成对在链（日志无缺口）')
  assert.equal((res!.payload as { error?: string }).error, 'aborted-before-dispatch')
  assert.ok(
    !log.events.some((e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown>).error === 'authorization-denied'),
    '取消 ≠ 拒绝：不落 authorization-denied（denies 不计）',
  )
})

test('S-01: 停止后等待卡以 cancelled 归 false（迟到拒绝）→ aborted 收口而非 blocked（blockOnDeny 不误触）', async () => {
  const log = new SessionLog('s87')
  const ran = { n: 0 }
  const signal = { aborted: false }
  let resolveAuthz!: (v: boolean) => void
  const model = async (): Promise<ModelStep> => ({
    stopReason: 'toolUse',
    toolCalls: [{ id: 'c1', tool: 'fs_write', args: {} }],
  })
  const runP = runTurn({
    log, turnId: 'T1', model,
    tools: new Map([['fs_write', writeTool(ran)]]),
    preset: { mode: 'confirm', blockOnDeny: true, authorize: () => new Promise<boolean>((resolve) => { resolveAuthz = resolve }) },
    signal,
  })
  await new Promise((r) => setTimeout(r, 10))
  signal.aborted = true
  resolveAuthz(false) // 宿主取消等待卡（cancelled → approve:false）迟到返回
  const result = await runP
  assert.equal(result.reason, 'aborted', '停止收口 aborted——旧形态 denies=1 + blockOnDeny 会误记 blocked')
  assert.equal(ran.n, 0)
  const res = log.events.find((e) => e.kind === 'toolResult')
  assert.equal((res!.payload as { error?: string }).error, 'aborted-before-dispatch')
})

test('S-01 反向护栏: 未停止时批准照常派发（authorization-denied granted:true 留痕语义不变）', async () => {
  const log = new SessionLog('s87')
  const ran = { n: 0 }
  let stepped = false
  const model = async (): Promise<ModelStep> => {
    if (!stepped) {
      stepped = true
      return { stopReason: 'toolUse', toolCalls: [{ id: 'c1', tool: 'fs_write', args: {} }] }
    }
    return { stopReason: 'stop' }
  }
  const result = await runTurn({
    log, turnId: 'T1', model,
    tools: new Map([['fs_write', writeTool(ran)]]),
    preset: { mode: 'confirm', authorize: async () => true },
  })
  assert.equal(result.reason, 'completed', '工具运行后模型自然停（completed）——批准路径正常走完')
  assert.equal(ran.n, 1, '正常批准路径派发不受二次检查影响')
  const granted = log.events.find((e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown>).error === 'authorization-denied')
  assert.ok(granted, 'gated-call 留痕在链')
  assert.equal((granted!.payload as Record<string, unknown>).granted, true)
})

test('S-02 配套: 超时竞速落定后迟到批准不翻转决策（单 commit）+ 计时器即清', async () => {
  const log = new SessionLog('s87')
  const svc = new AuthzService({ log, timeoutMs: 30 })
  let resolveApprove!: (v: boolean) => void
  const decision = await svc.decideByUser(
    { authorizationId: 's87:late-approve', actor: 'user', capability: 'fs-write', resource: 'out/a.txt' },
    () => new Promise<boolean>((resolve) => { resolveApprove = resolve }),
  )
  assert.equal(decision.decision, 'EXPIRED')
  assert.equal(decision.decidedBy, 'timeout')
  resolveApprove(true) // 迟到批准——竞速已落定，必须被丢弃（宿主镜像超时同口径）
  await new Promise((r) => setTimeout(r, 20))
  const authzEvents = log.events.filter((e) => e.turnId === 'authz:s87:late-approve')
  assert.equal(authzEvents.length, 1, '决策单 commit（迟到批准不落链）')
  assert.equal((authzEvents[0]!.payload as { decision?: string }).decision, 'EXPIRED')
})
