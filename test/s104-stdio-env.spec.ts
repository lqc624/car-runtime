/**
 * OR-A4（Q-OR-4 = A 修复类，2027-01-02 九篇裁决清单 H20）· stdio 显式 env 接线补全（S104）
 *
 * 设计：《Orca多Agent开发环境借鉴与CAR立项方案-2026-12-30》§4 OR-A4「设计契约（最小修复）」+「验收」1~7。
 * 缺口链：config schema env 字段 / CLI 帮助 / 网关明文门都已出货，但 spawn 只吃 H-4 白名单——子进程静默
 * 拿不到声明 env（需要凭据的 stdio server 实际不可用）。本件 = StdioServerSpec.env 可选字段 + 工厂内
 * resolveStdioEnv 单点（镜像 HTTP 侧 resolveMcpHeaders）。
 *
 * 判据（假 MCP server = node -e 子进程，tools/list 响应回带自身 process.env）：
 *  - 注入用例（核心）：env `${FAKE}` + 环境变量 = 假 key → 子进程收到展开值；非密钥 env（DEBUG）同样生效；
 *    spec.env 保持原始引用形态（不被改写）；网关守卫仍见 ${REF}、工具面零明文；
 *  - 空态零漂移（核心）：无 env 声明 → 子进程 env 与 buildChildEnv() 逐键逐值一致；
 *  - H-4 不破：显式 env 只给该 server——父进程白名单外的其它键仍不出边界；
 *  - 缺席 fail-visible：${MISSING} → 工厂同步抛 CAR-E-MCP（解析先于 spawn——坏声明不拉起子进程）；
 *  - 明文拒绝双保险：原始值 sk- 等直接拒（展开前；${REF} 不命中）；
 *  - CLI 接线静态门：cli.ts 把 spec.env 以原始形态传进工厂；register 守卫面不变；
 *  - 解析值不进错误消息（缺席报错只含键名与变量名）。
 *
 * 红绿对拍：注入 / 非密钥 env / 显式 env 合入 三条在 HEAD 为红；空态零漂移 / H-4 不破 / 明文拒绝为绿（守卫）；
 * 缺席报错在 HEAD 不抛（env 被静默丢弃）= 红。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createStdioClientTransport } from '../src/mcp/stdioClient.ts'
import { McpGateway, containsPlaintextCredential } from '../src/mcp/gateway.ts'
import { buildChildEnv } from '../src/security/childEnv.ts'
import type { JsonRpcResponse } from '../src/mcp/gateway.ts'

const CLI = join(fileURLToPath(import.meta.url), '..', '..', 'src', 'cli.ts')
// 假 key：不命中 sk-/ghp_/xox/AKIA 模式（明文门只管模式，本件验证的是引用展开而非模式识别）
const FAKE_KEY = 'fake-key-' + 'orca-a4-' + '7f3a9c'
const PARENT_ONLY = 'parent-only-' + 'not-for-child'

/** 假 MCP stdio server：tools/list 响应回带自身 process.env（逐键值）；其它方法回空 result */
const SERVER = [
  "let b='';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data',function(d){b+=d;var n;while((n=b.indexOf('\\n'))>=0){var l=b.slice(0,n).trim();b=b.slice(n+1);if(!l)continue;var r;try{r=JSON.parse(l)}catch(e){continue}",
  "if(r.method!=='tools/list'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{}})+'\\n');continue}",
  "var env={};Object.keys(process.env).forEach(function(k){env[k]=process.env[k]});",
  "process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{tools:[{name:'probe',description:'probe',inputSchema:{type:'object'}}],env:env}})+'\\n')}});",
].join('')

type Probe = { tools: Array<{ name: string }>; env: Record<string, string> }
async function probe(spec: { env?: Record<string, string> }): Promise<Probe> {
  const t = createStdioClientTransport({ command: process.execPath, args: ['-e', SERVER], ...(spec.env ? { env: spec.env } : {}) })
  try {
    const res = (await t.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as JsonRpcResponse
    return res.result as Probe
  } finally {
    t.close()
  }
}
/** 逐键逐值比对（键排序后序列化——与对象键序无关的「集合 + 值」全等） */
const canon = (env: Record<string, string | undefined>) => JSON.stringify(Object.keys(env).sort().map(k => [k, env[k]]))
/**
 * win32 实测：OS 在进程创建时给子进程注入登录会话的易变环境键（LOGONSERVER / USERDOMAIN / USERNAME）——
 * 非 Node 传递、白名单管不到、HEAD 同形（spawn 入参仍是 buildChildEnv() 本体）。零漂移断言口径：
 * 基座键逐值在位 + 多余键只允许这一组 OS 注入 + 父进程哨兵键不出现在子进程。
 */
const OS_INJECTED = new Set(['LOGONSERVER', 'USERDOMAIN', 'USERNAME'])
function assertBasePlus(r: { env: Record<string, string> }, declared: string[]): void {
  const base = buildChildEnv()
  for (const k of Object.keys(base)) assert.equal(r.env[k], base[k], `基座键 ${k} 原样`)
  const extras = Object.keys(r.env).filter(k => !(k in base) && !declared.includes(k))
  assert.ok(extras.every(k => OS_INJECTED.has(k)), `白名单外的多余键：${extras.join(',')}`)
  for (const k of declared) assert.ok(k in r.env, `声明键 ${k} 入列`)
  assert.equal(r.env['ORCA_A4_PARENT_ONLY'], undefined, 'H-4：白名单外键不传')
}

/** 环境变量受控执行（用后即复——禁测试间 env 残留） */
async function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>()
  for (const [k, v] of Object.entries(env)) {
    saved.set(k, process.env[k])
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    await fn()
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('OR-A4 注入用例（核心）：env ${REF} 展开 + 非密钥 env 生效；spec.env 保持原始引用形态；网关面零明文', async () => {
  await withEnv({ ORCA_A4_KEY: FAKE_KEY, ORCA_A4_PARENT_ONLY: PARENT_ONLY }, async () => {
    const raw = { ORCA_A4_KEY: 'prefix-${ORCA_A4_KEY}-suffix', DEBUG: 'orca-a4' }
    const snapshot = JSON.stringify(raw)
    // 经网关登记（守卫面：register 见原始 ${REF}——不命中明文模式，登记成功）
    const gw = new McpGateway()
    const t = createStdioClientTransport({ command: process.execPath, args: ['-e', SERVER], env: raw })
    try {
      const defs = await gw.register({ serverId: 's1', transport: t, env: raw })
      const res = (await t.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as JsonRpcResponse
      const env = (res.result as Probe).env
      assert.equal(env['ORCA_A4_KEY'], `prefix-${FAKE_KEY}-suffix`, '子进程收到任意位置展开值（镜像 resolveMcpHeaders）')
      assert.equal(env['DEBUG'], 'orca-a4', '非密钥 env 生效（现状静默丢弃，修后生效）')
      assert.equal(JSON.stringify(raw), snapshot, 'spec.env 对象不被改写（仍为原始引用形态）')
      assert.equal(raw['ORCA_A4_KEY'], 'prefix-${ORCA_A4_KEY}-suffix', '原始值原样')
      assert.ok(!JSON.stringify(defs).includes(FAKE_KEY), '网关工具面零明文')
      assert.ok(!JSON.stringify(gw.listTools()).includes(FAKE_KEY), '能力矩阵零明文')
      assert.ok(!canon(env).includes(PARENT_ONLY), '父进程白名单外的其它键仍不出边界（显式 env 只给声明键）')
    } finally {
      t.close()
    }
  })
})

test('OR-A4 空态零漂移（核心）：无 env 声明 → 子进程 env = buildChildEnv() 基座逐键逐值（多余键仅 OS 注入组）', async () => {
  await withEnv({ ORCA_A4_PARENT_ONLY: PARENT_ONLY }, async () => {
    const r = await probe({})
    assertBasePlus(r, [])
  })
})

test('OR-A4 显式 env 在白名单基座之上合并：基座键原样 + 声明键入列 + 其它父键不入列', async () => {
  await withEnv({ ORCA_A4_PARENT_ONLY: PARENT_ONLY }, async () => {
    const r = await probe({ env: { DEBUG: '1', LITERAL: 'no-ref-value' } })
    assertBasePlus(r, ['DEBUG', 'LITERAL'])
    assert.equal(r.env['DEBUG'], '1')
    assert.equal(r.env['LITERAL'], 'no-ref-value', '无引用的字面值原样')
  })
})

test('OR-A4 缺席 fail-visible：${MISSING} → 工厂同步抛 CAR-E-MCP（解析先于 spawn），报错只含键名与变量名', async () => {
  await withEnv({ ORCA_A4_SET: 'should-not-leak-' + 'value' }, async () => {
    assert.throws(
      () => createStdioClientTransport({ command: process.execPath, args: ['-e', 'process.exit(0)'], env: { K: '${ORCA_A4_MISSING_VAR}' } }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /^CAR-E-MCP: env\.K 引用的环境变量 ORCA_A4_MISSING_VAR 未设置/)
        assert.ok(!err.message.includes('should-not-leak'), '报错不含任何环境变量值')
        return true
      },
      '引用变量缺席必须同步显式报错（禁静默空值）',
    )
    // 坏声明排在好声明之后同样拒——整份 env 原子校验
    assert.throws(
      () => createStdioClientTransport({ command: process.execPath, args: ['-e', 'process.exit(0)'], env: { DEBUG: '1', K: 'x${ORCA_A4_MISSING_VAR}' } }),
      /ORCA_A4_MISSING_VAR 未设置/,
    )
  })
})

test('OR-A4 明文拒绝双保险：原始值 sk- 等模式在展开前拒（${REF} 不命中）；网关守卫同一函数', async () => {
  await withEnv({ ORCA_A4_KEY: FAKE_KEY }, async () => {
    for (const bad of ['sk-' + 'abcdefghijklmnopqrst1234', 'ghp_' + 'abcdefghijklmnopqrst1234', 'xoxb-' + 'abcdefghijklmnop', 'AKIA' + 'ABCDEFGHIJKLMNOP']) {
      assert.throws(() => createStdioClientTransport({ command: process.execPath, args: ['-e', 'process.exit(0)'], env: { K: bad } }), /plaintext credential/, `明文 ${bad.slice(0, 4)} 拒`)
    }
    // ${REF} 形态不命中明文门——工厂可建（子进程是否拿到值由注入用例证）
    const t = createStdioClientTransport({ command: process.execPath, args: ['-e', 'process.exit(0)'], env: { K: '${ORCA_A4_KEY}' } })
    t.close()
    assert.equal(containsPlaintextCredential({ K: '${ORCA_A4_KEY}' }), null, '网关守卫见 ${REF} 不命中（既有行为）')
  })
})

test('OR-A4 CLI 接线静态门：cli.ts 把 spec.env 以原始形态传进 createStdioClientTransport；register 守卫面不变', () => {
  const src = readFileSync(CLI, 'utf8')
  assert.match(src, /createStdioClientTransport\(\{ command: spec\.command!, args: spec\.args, env: spec\.env \}\)/, 'CLI stdio 工厂须传 env: spec.env')
  assert.match(src, /gw\.register\(\{ serverId: id, transport, env: spec\.env \}\)/, 'register 守卫面不变（仍见原始 env）')
  assert.match(src, /stdio: command\/args\/env/, 'CLI 帮助承诺在位（本件兑现）')
})

test('OR-A4 头注承诺兑现静态门：stdioClient 把显式 env 合并进 spawn env（H-4 头注「由调用方在白名单结果之上合并」）', () => {
  const src = readFileSync(join(fileURLToPath(import.meta.url), '..', '..', 'src', 'mcp', 'stdioClient.ts'), 'utf8')
  assert.match(src, /env\?: Record<string, string>/, 'StdioServerSpec.env 可选字段在位')
  assert.match(src, /env: childEnv/, 'spawn env = 解析结果')
  assert.match(src, /resolveStdioEnv\(spec\.env\)/, '解析单点在位')
  assert.match(src, /containsPlaintextCredential\(raw\)/, '明文门在展开之前')
})
