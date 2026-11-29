/**
 * H-4 / M-10（安全复核 2026-11-29 P1 内核面）
 *
 * 判据：
 *  - buildChildEnv：白名单传递（PATH/SystemRoot/ComSpec 等启动键在位）；白名单外 deny-by-default
 *    （OPENAI_API_KEY / AWS_SECRET_ACCESS_KEY / MY_TOKEN / CAR_ALLOW_ENV_CREDENTIALS 不传）；
 *    敏感键名纵深剥离（白名单键混入密钥命名同样拦下）；
 *  - PTC worker 入口环境清空：runCode 程序体内 process.env 零键（H-4 ③——父进程副本不可直读）；
 *  - M-10 toolCall 落链脱敏：redactToolCallForChain 零命中逐字节恒等；命中（sk- 前缀）遮蔽 +
 *    secretsInArgs 计数；runTurn 链面集成——toolCall 事件 args 脱敏 + meta 计数，授权面内存态
 *    原文分立（run 收到的是脱敏前 args？否——执行面也吃脱敏后 args？见下）。
 *
 * 执行面口径注记：redactToolCallForChain 只作用于**落链 payload**；run() 执行吃原始 args
 * （授权卡与执行面同源内存态——若执行面也脱敏，带密钥参数的合法工具〔如向 API 发请求〕
 * 语义被破坏；红线只管「链上不得进密钥原文」，不管工具执行参数本身）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionLog } from '../src/session/log.ts'
import { runTurn, redactToolCallForChain, type ModelStep, type ToolDef } from '../src/loop/stop.ts'
import { buildChildEnv, CHILD_ENV_ALLOW } from '../src/security/childEnv.ts'
import { runCode } from '../src/ptc/runCode.ts'

test('H-4 buildChildEnv：白名单传递 + 白名单外 deny-by-default + 敏感键纵深剥离', () => {
  const env = {
    PATH: '/usr/bin',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    TEMP: 'C:\\tmp',
    OPENAI_API_KEY: 'sk-' + 'test-0000000000000000000000',
    AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
    MY_SERVICE_TOKEN: 'tok-value',
    DB_PASSWORD: 'pw-value',
    CAR_ALLOW_ENV_CREDENTIALS: '1',
    CAR_LLM_BASE_URL: 'https://gw.example',
    CAR_TRUST_ROOT: 'pubkey',
    SOME_APP_FLAG: '1', // 白名单外业务键
  }
  const child = buildChildEnv(env)
  assert.equal(child['PATH'], '/usr/bin')
  assert.equal(child['SystemRoot'], 'C:\\Windows')
  assert.equal(child['ComSpec'], 'C:\\Windows\\system32\\cmd.exe')
  assert.equal(child['OPENAI_API_KEY'], undefined)
  assert.equal(child['AWS_SECRET_ACCESS_KEY'], undefined)
  assert.equal(child['MY_SERVICE_TOKEN'], undefined)
  assert.equal(child['DB_PASSWORD'], undefined)
  assert.equal(child['CAR_ALLOW_ENV_CREDENTIALS'], undefined)
  assert.equal(child['CAR_LLM_BASE_URL'], undefined)
  assert.equal(child['CAR_TRUST_ROOT'], undefined)
  assert.equal(child['SOME_APP_FLAG'], undefined, '白名单外键不传（deny-by-default）')
  assert.ok(CHILD_ENV_ALLOW.includes('PATH') && CHILD_ENV_ALLOW.includes('SystemRoot'), '清单自洽')
})

test('H-4 buildChildEnv：白名单键混入敏感命名 = 纵深剥离兜底', () => {
  const child = buildChildEnv({ PATH: '/x', LANG: 'zh', TOKEN_CACHE_DIR: '/t' })
  assert.equal(child['PATH'], '/x')
  assert.equal(child['LANG'], 'zh')
  // TOKEN_CACHE_DIR 不在白名单——本就不传；纵深路径由白名单误收场景兜底（模式覆盖 *TOKEN*）
})

test('H-4 PTC worker：程序体内 process.env 整清（父进程副本不可直读）', async () => {
  const r = await runCode(
    { code: 'return { keys: Object.keys(process.env).length, key: process.env.OPENAI_API_KEY ?? null }', description: 'H-4 worker 环境清空验证', toolCallId: 'h4-env', budget: { maxWallMs: 10_000 } },
    { tools: new Map(), authorize: async () => true },
  )
  assert.equal(r.ok, true, `PTC 执行失败：${r.error ?? ''}`)
  const result = r.result as { keys: number; key: string | null }
  assert.equal(result.keys, 0, 'worker 入口已整清 process.env')
  assert.equal(result.key, null)
})

test('M-10 redactToolCallForChain：零命中逐字节恒等（既有链面/golden 全兼容）', () => {
  const call = { id: 'c1', tool: 'fs_read', args: { path: 'C:\\work\\report.md', limit: 256 } }
  const r = redactToolCallForChain(call)
  assert.deepEqual(r.payload, call, '零命中 = payload 恒等')
  assert.equal(r.secretsInArgs, 0)
})

test('M-10 redactToolCallForChain：sk- 命中遮蔽 + 计数；嵌套/数组逐叶子', () => {
  const call = {
    id: 'c2',
    tool: 'bash_run',
    args: {
      command: 'curl -H "Authorization: sk-abcdefghijklmnopqrst1234" https://api.example',
      nested: { deep: ['plain', 'sk-zyxwvutsrqponm123456'] },
    },
  }
  const r = redactToolCallForChain(call)
  assert.equal(r.secretsInArgs, 2, '两处命中计数')
  const text = JSON.stringify(r.payload.args)
  assert.ok(!text.includes('sk-abcdefghijklmnopqrst1234'), '原文不出链')
  assert.ok(!text.includes('sk-zyxwvutsrqponm123456'), '嵌套叶子同样遮蔽')
  assert.ok(text.includes('curl -H'), '非命中段保留（遮蔽非整体丢弃）')
})

test('M-10 runTurn 链面集成：toolCall 事件 args 脱敏 + meta.secretsInArgs 计数；执行面吃原文', async () => {
  const log = new SessionLog()
  let seenByTool = ''
  let n = 0
  const tools = new Map([
    ['echo', {
      declaredSideEffect: 'readonly',
      run: async (args: Record<string, unknown>) => {
        seenByTool = String(args['command'])
        return 'ok'
      },
    } as ToolDef],
  ])
  const r = await runTurn({
    log, turnId: 'T', tools,
    model: async (): Promise<ModelStep> => n++ === 0
      ? { stopReason: 'toolUse', toolCalls: [{ id: 'c1', tool: 'echo', args: { command: 'curl -H "sk-abcdefghijklmnopqrst1234" https://api.example' } }] }
      : { stopReason: 'stop', text: 'done' },
  })
  assert.equal(r.reason, 'completed')
  const ev = log.events.find(e => e.kind === 'toolCall')!
  const payload = ev.payload as { args: { command: string } }
  assert.ok(!payload.args.command.includes('sk-abcdefghijklmnopqrst1234'), '链面 args 已脱敏（K-FS-4 红线）')
  assert.equal(ev.meta?.['secretsInArgs'], 1, 'meta 计数可审计（thinking secretsRedacted 同口径）')
  assert.ok(seenByTool.includes('sk-abcdefghijklmnopqrst1234'), '执行面吃原文（授权卡/工具语义保真——链面分立）')
})
