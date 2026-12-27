/**
 * s96 · 1.30.2 授权留痕 reason 脱敏（清单 F1，2026-12-27 用户令「F 组七项」= 按建议 → A 内核修）
 *
 * 缺口（无头探针两场景实证）：宿主把 resource（命令 / 路径 / URL / 参数 JSON 前 120 字）拼进授权原因串
 * （`session policy grant (always-allow): ${req.resource}` 等），而 #commit 原样写 meta——同一调用的 toolCall
 * 事件参数已脱敏（M-10），授权留痕却成了链上唯一的密钥明文副本（K-FS-4「链上不得进密钥原文」）。
 *
 * 修法：#commit（唯一出口）落链前 reason 过 redactSecrets；缓存对象与落链 meta 同为脱敏形态。
 *
 * 覆盖：
 *  - 会话策略直判 / 规则直判：原因串里的假 key → 链上 meta.reason 为遮蔽形态，原文不出现
 *  - 不含密钥的 reason 逐字节不变（旧链零漂移）：四个模板 + 超时原因 + 用户附注不在本修范围
 *  - 幂等缓存：同 id 重放返回同一决策对象（已脱敏），不新增事件
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLog } from '../src/session/log.ts'
import { AuthzService } from '../src/authz/authz.ts'

/** 编造的假 key（仅测试夹具；形态过 L1 前缀 + L2 熵 + L3 语境三道检测）。拼接构造——避免源码字面量命中粗规则扫描（G-03） */
const FAKE = 'sk-' + 'Probe7Kq2x9Lm4Vb8Tq3Zn6Wd5Rc1Hy0Ee9FAKE'
const MASKED = 'sk-P****FAKE' // ≥16 字符：保留首尾 4（maskToken 口径）
const BASE = { actor: 'p', capability: 'fs-write' as const }

function authzEvents(log: SessionLog) {
  return log.events.filter((e) => e.turnId.startsWith('authz:'))
}
function reasonOnChain(log: SessionLog, id: string): unknown {
  const ev = authzEvents(log).find((e) => e.turnId === `authz:${id}`)
  assert.ok(ev, `授权留痕事件 authz:${id} 应在链上`)
  return (ev!.meta as Record<string, unknown>)['reason']
}

test('S96-1 会话策略直判：resource 里的假 key 不进链（meta.reason 遮蔽，前缀保留）', () => {
  const log = new SessionLog()
  const authz = new AuthzService({ log, timeoutMs: 500 })
  const resource = `{"command":"echo ${FAKE}"}`
  const d = authz.decideBySessionPolicy({ ...BASE, authorizationId: 'A-s96-1', resource })
  const onChain = reasonOnChain(log, 'A-s96-1')
  assert.equal(onChain, `session policy grant (always-allow): {"command":"echo ${MASKED}"}`, '链上原因 = 遮蔽形态')
  assert.ok(!String(onChain).includes(FAKE), '原文不出现')
  assert.equal(d.decision, 'APPROVED')
  assert.equal(d.decidedBy, 'policy')
  assert.equal(d.reason, onChain, '返回给宿主的决策对象同为脱敏形态（不留明文副本）')
})

test('S96-2 规则直判：宿主给的 reason 里的假 key 同样被兜住', () => {
  const log = new SessionLog()
  const authz = new AuthzService({ log, timeoutMs: 500 })
  const d = authz.decideByRule(
    { ...BASE, authorizationId: 'A-s96-2', resource: '/ws/a.txt' },
    { decision: 'DENIED', reason: `cmd-rule:demo deny — ${FAKE}` },
  )
  assert.equal(reasonOnChain(log, 'A-s96-2'), `cmd-rule:demo deny — ${MASKED}`)
  assert.equal(d.reason, `cmd-rule:demo deny — ${MASKED}`)
  assert.equal(d.decision, 'DENIED')
})

test('S96-3 不含密钥的 reason 逐字节不变（旧链零漂移）：策略 / 会话策略 / 规则 / 人审 / 超时', async () => {
  const log = new SessionLog()
  const authz = new AuthzService({ log, timeoutMs: 40 })
  // readonly 策略拒绝
  const plain = 'session policy grant (always-allow): /ws/a.txt'
  const d1 = authz.decideBySessionPolicy({ ...BASE, authorizationId: 'A-s96-3a', resource: '/ws/a.txt' })
  assert.equal(d1.reason, plain)
  assert.ok(d1.reason === plain, '原字符串对象原样返回（未被重排）')
  const d2 = authz.decideByPolicy({ ...BASE, authorizationId: 'A-s96-3b', resource: '/ws/b.txt' }, 'readonly')
  assert.equal(d2.reason, 'write-class capability "fs-write" denied in readonly mode')
  const ruleReason = 'file-rule:r1 deny write'
  const d3 = authz.decideByRule({ ...BASE, authorizationId: 'A-s96-3c', resource: '/ws/c.txt' }, { decision: 'DENIED', reason: ruleReason })
  assert.ok(d3.reason === ruleReason)
  const d4 = await authz.decideByUser({ ...BASE, authorizationId: 'A-s96-3d', resource: '/ws/d.txt' }, async () => true)
  assert.equal(d4.reason, 'user approved within timeout')
  const d5 = await authz.decideByUser({ ...BASE, authorizationId: 'A-s96-3e', resource: '/ws/e.txt' }, async () => false)
  assert.equal(d5.reason, 'user denied within timeout')
  const d6 = await authz.decideByUser({ ...BASE, authorizationId: 'A-s96-3f', resource: '/ws/f.txt' }, () => new Promise<boolean>(() => {}))
  assert.equal(d6.reason, 'approval timeout after 40ms (default-deny)')
  assert.deepEqual(
    authzEvents(log).map((e) => [(e.meta as Record<string, unknown>)['reason']]),
    [[plain], [d2.reason], [ruleReason], [d4.reason], [d5.reason], [d6.reason]],
    '链上原因与决策对象一致、无一处被改写',
  )
  // 参数 JSON / 路径 / URL 这类 resource 本身不含密钥时也不被改写（含连接串形态的普通 URL）
  const d7 = authz.decideBySessionPolicy({ ...BASE, authorizationId: 'A-s96-3g', resource: 'https://example.com/a?b=1&c=2' })
  assert.equal(d7.reason, 'session policy grant (always-allow): https://example.com/a?b=1&c=2')
})

test('S96-4 幂等缓存：同 id 重放返回同一决策对象（已脱敏），不新增事件', () => {
  const log = new SessionLog()
  const authz = new AuthzService({ log, timeoutMs: 500 })
  const first = authz.decideBySessionPolicy({ ...BASE, authorizationId: 'A-s96-4', resource: `token=${FAKE}` })
  const again = authz.decideBySessionPolicy({ ...BASE, authorizationId: 'A-s96-4', resource: '换一段 resource 也不重放出新决策' })
  assert.ok(again === first, '同一决策对象')
  assert.equal(authzEvents(log).length, 1, '链上只有一条')
  assert.equal(reasonOnChain(log, 'A-s96-4'), `session policy grant (always-allow): token=${MASKED}`)
  assert.ok(!JSON.stringify(log.events).includes(FAKE), '整条链不含假 key 原文')
})
