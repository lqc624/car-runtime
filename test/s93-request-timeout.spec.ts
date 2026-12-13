/**
 * s93 · 1.27.8 请求时限面（2026-12-13 用户裁决「立项，随 0.25.0 一起发」——批 B 真模型演练四发现：
 * 单请求整体时限 120s 硬编码 / 到点被归成「Provider 不可达·重试耗尽」且用量丢失 / thinking 预算不兑现
 * （网关侧，内核无修复面——登记）/【继续】对纯思考超时无效（到点的后果，随时限面消解））。
 *
 * 判据：
 *  - 单请求整体时限到点 = 本地中止、上游可达且在出流——单列细类 `deadline-exceeded` + 独立前缀
 *    `CAR-E-LLM-TIMEOUT`（不再以「Provider 不可达/重试耗尽」收口）；流停顿 = `stream-stalled`（可重试）；
 *  - `idleMs`（新增选项）= **字节级**停顿判定：连续无任何响应字节才中止（SSE 注释行 / keep-alive 不产
 *    chunk 但算「还活着」）；缺省关 = 1.27.7 行为不变（停顿最终由整体时限收口）；
 *  - 首字节超时语义不变（→ 重试 → transport-exhausted）；两族适配器 + 池装配透传；
 *  - 配置缝 `llm.timeoutMs` / `llm.idleMs`（正整数；缺省 = 120s / 关）；cli 接线；
 *  - turnEnd meta.kind 传播 + retryable 随细类；截断前已完成的请求 usage 事实不吞（禁估算补造）。
 *
 * 计时类用例的窗口取宽（本机负载敏感——QS-05 同族登记）：只钉「触发 / 不触发」与量级，不钉精确毫秒。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenAICompatAdapter, createAnthropicAdapter, RuntimeCore, type LlmAdapter, type LlmChunk, type LlmRequest } from '../src/runtime-core/llm.ts'
import { chatStep } from '../src/runtime-core/chatStep.ts'
import { runTurn, type ToolDef } from '../src/loop/stop.ts'
import { SessionLog } from '../src/session/log.ts'
import { assembleModelPool } from '../src/load/pool.ts'
import { loadCarConfig, mergeLlmConfig } from '../src/load/config.ts'

const BASE_REQ: LlmRequest = { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [] }

/** 本地 SSE 服务（handler 自主控制响应形态；loopback TLS 豁免面内） */
function sseServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      resolve({ port, close: () => new Promise<void>((r) => server.close(() => r())) })
    })
  })
}

async function collect(stream: AsyncIterable<LlmChunk>): Promise<LlmChunk[]> {
  const out: LlmChunk[] = []
  for await (const c of stream) out.push(c)
  return out
}

/** 持续出流的 SSE（每 periodMs 一条 content delta；连接关闭即停）——到点用例的「上游仍在出流」现场 */
const talkingForever = (periodMs: number) => (_q: IncomingMessage, res: ServerResponse): void => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const tick = setInterval(() => {
    if (!res.writableEnded) res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
  }, periodMs)
  res.on('close', () => clearInterval(tick))
}

// ==================== 到点 / 停顿：新细类产出 ====================

test('S93-1 单请求整体时限到点 → kind=deadline-exceeded（上游可达且在出流——不再是 stream-midbreak），单次请求不重试', async () => {
  let requests = 0
  const srv = await sseServer((q, res) => { requests++; talkingForever(15)(q, res) })
  try {
    const adapter = createOpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${srv.port}/v1`, provider: 'openai-compat', retries: 0, firstByteMs: 5_000, timeoutMs: 250, backoffMs: [1] })
    const chunks = await collect(adapter.chat(BASE_REQ))
    const last = chunks.at(-1)!
    assert.equal(last.finishReason, 'error', '以 error chunk 收口')
    assert.equal(last.error?.kind, 'deadline-exceeded', '到点单列细类')
    assert.match(last.error!.message, /整体时限 250ms 到点/, '文案带时限真值')
    assert.match(last.error!.message, /本地中止/, '明示本地中止（上游仍在出流）')
    assert.ok(chunks.length > 1, '到点前已收到的内容照常产出（不吞）')
    assert.equal(requests, 1, '已消费 chunk 不可重放——到点不重试')
  } finally { await srv.close() }
})

test('S93-2 idleMs：上游停发（连接健在）→ 连续无数据到 idleMs 即中止 → kind=stream-stalled，远早于整体时限', async () => {
  const srv = await sseServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
    // 之后停发但保持连接（停顿现场）
  })
  try {
    const adapter = createOpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${srv.port}/v1`, provider: 'openai-compat', retries: 0, firstByteMs: 5_000, timeoutMs: 5_000, idleMs: 150, backoffMs: [1] })
    const started = Date.now()
    const chunks = await collect(adapter.chat(BASE_REQ))
    const elapsed = Date.now() - started
    const last = chunks.at(-1)!
    assert.equal(last.finishReason, 'error')
    assert.equal(last.error?.kind, 'stream-stalled', '停顿单列细类')
    assert.match(last.error!.message, /停顿——连续 150ms 无数据/)
    assert.ok(elapsed >= 140 && elapsed < 3_000, `按 idleMs 中止（实测 ${elapsed}ms；总时限 5000ms 远未到）`)
  } finally { await srv.close() }
})

test('S93-3 idleMs：上游持续出流则不计停顿（总时长超 idleMs 仍正常收口）', async () => {
  const srv = await sseServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let n = 0
    const tick = setInterval(() => {
      if (res.writableEnded) return
      res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
      if (++n === 8) {
        clearInterval(tick)
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }, 40)
    res.on('close', () => clearInterval(tick))
  })
  try {
    const adapter = createOpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${srv.port}/v1`, provider: 'openai-compat', retries: 0, firstByteMs: 5_000, timeoutMs: 5_000, idleMs: 120, backoffMs: [1] })
    const chunks = await collect(adapter.chat(BASE_REQ))
    const last = chunks.at(-1)!
    assert.equal(last.finishReason, 'stop', '总时长 ~320ms > idleMs 120ms——持续出流不触发停顿')
    assert.ok(chunks.every((c) => c.error === undefined), '零 error chunk')
  } finally { await srv.close() }
})

test('S93-4 idleMs 按字节计时（不按 chunk）：SSE 注释行 / keep-alive 不产 chunk 但也算「还活着」', async () => {
  const srv = await sseServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
    let pings = 0
    const tick = setInterval(() => {
      if (res.writableEnded) return
      if (pings < 8) { pings++; res.write(': ping\n\n'); return } // 注释行（SSE 心跳；解析层显式跳过）
      clearInterval(tick)
      res.write('data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    }, 50)
    res.on('close', () => clearInterval(tick))
  })
  try {
    const adapter = createOpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${srv.port}/v1`, provider: 'openai-compat', retries: 0, firstByteMs: 5_000, timeoutMs: 5_000, idleMs: 150, backoffMs: [1] })
    const chunks = await collect(adapter.chat(BASE_REQ))
    const last = chunks.at(-1)!
    assert.equal(last.finishReason, 'stop', '心跳 400ms 期间零 chunk——按字节计时不判停顿（按 chunk 计时会误杀）')
    assert.equal(chunks.filter((c) => c.delta).map((c) => c.delta).join(''), 'ab')
  } finally { await srv.close() }
})

test('S93-5 idleMs 缺省关（兼容线）：停顿最终由整体时限收口 → kind=deadline-exceeded（1.27.7 前是 stream-midbreak——语义纠正，登记）', async () => {
  const srv = await sseServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
  })
  try {
    const adapter = createOpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${srv.port}/v1`, provider: 'openai-compat', retries: 0, firstByteMs: 5_000, timeoutMs: 200, backoffMs: [1] })
    const chunks = await collect(adapter.chat(BASE_REQ))
    assert.equal(chunks.at(-1)!.error?.kind, 'deadline-exceeded')
  } finally { await srv.close() }
})

test('S93-6 首字节超时语义不变：零字节 → 不判停顿（idleMs 在场也不改）→ 重试耗尽 transport-exhausted', async () => {
  const srv = await sseServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }) })
  try {
    const adapter = createOpenAICompatAdapter({ baseUrl: `http://127.0.0.1:${srv.port}/v1`, provider: 'openai-compat', retries: 0, firstByteMs: 120, timeoutMs: 5_000, idleMs: 80, backoffMs: [1] })
    await assert.rejects(
      () => collect(adapter.chat(BASE_REQ)),
      (e: unknown) => {
        const m8 = e as { name?: string; kind?: string; message?: string }
        assert.equal(m8.name, 'CarM8Error')
        assert.equal(m8.kind, 'transport-exhausted', '首字节超时仍按不可达族（源头无应答）')
        assert.match(m8.message!, /尝试 1\/1/)
        return true
      },
    )
  } finally { await srv.close() }
})

test('S93-7 anthropic 族同口径：到点 → deadline-exceeded（共享引擎，两族不漂移）', async () => {
  const srv = await sseServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"type":"message_start","message":{"role":"assistant","usage":{"input_tokens":3}}}\n\n')
    const tick = setInterval(() => {
      if (res.writableEnded) return
      res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}\n\n')
    }, 15)
    res.on('close', () => clearInterval(tick))
  })
  try {
    const adapter = createAnthropicAdapter({ baseUrl: `http://127.0.0.1:${srv.port}`, retries: 0, firstByteMs: 5_000, timeoutMs: 250, backoffMs: [1] })
    const chunks = await collect(adapter.chat(BASE_REQ))
    assert.equal(chunks.at(-1)!.error?.kind, 'deadline-exceeded')
  } finally { await srv.close() }
})

// ==================== runTurn 传播：细类 → 错误面 → turnEnd ====================

function coreWith(id: string, script: Array<LlmChunk[]>): RuntimeCore {
  const core = new RuntimeCore()
  let call = 0
  core.registry.register({
    id,
    async *chat(): AsyncIterable<LlmChunk> {
      yield* script[Math.min(call++, script.length - 1)]!
    },
  } as LlmAdapter)
  return core
}

const turnEndMeta = (log: SessionLog, turnId: string): Record<string, unknown> | undefined =>
  log.events.filter((e) => e.kind === 'turnEnd' && e.turnId === turnId).at(-1)?.meta as Record<string, unknown> | undefined

const USAGE: LlmChunk = { usage: { inputTokens: 100, outputTokens: 7, cacheReadTokens: 0, cacheCreationTokens: 0, model: 'm1', adapterId: 'fake', providerRaw: { input_tokens: 100, output_tokens: 7 } } }

test('S93-8 到点错误面：CAR-E-LLM-TIMEOUT 独立前缀 + userHint + retryable=false（不建议原样重试）；已落 usage 事实不吞', async () => {
  const log = new SessionLog('s93-deadline')
  log.append('user', 'user', 'T1', 'hi')
  const core = coreWith('fake-deadline', [[
    { delta: '部分正文' },
    USAGE,
    { finishReason: 'error', error: { code: 'B080001', message: '单请求整体时限 120000ms 到点——本地中止（上游仍在出流；已收内容保留）', kind: 'deadline-exceeded' } },
  ]])
  const result = await runTurn({
    log, turnId: 'T1',
    model: () => chatStep({ core, log, turnId: 'T1', model: 'm1', tools: [] }),
    tools: new Map<string, ToolDef>(),
  })
  assert.equal(result.reason, 'error')
  const meta = turnEndMeta(log, 'T1')!
  assert.equal(meta.kind, 'deadline-exceeded')
  assert.match(String(meta.detail), /CAR-E-LLM-TIMEOUT/, '独立前缀——不再报「Provider 不可达/重试耗尽」')
  assert.match(String(meta.detail), /整体时限 120000ms 到点/)
  assert.match(String(meta.userHint), /超出时限/)
  assert.equal(meta.retryable, false, '到点不建议原样重试（同参数必再撞线）')
  assert.ok(log.events.some((e) => e.kind === 'usage' && (e.payload as { input?: number }).input === 100), '中止前已完成的 usage 事实照常落链（禁估算补造的另一面 = 真值不吞）')
  assert.notEqual(meta.usageMissing, true, '本轮有 usage 事实——不得标「未采集」')
  assert.ok(log.events.some((e) => e.kind === 'assistant' && e.payload === '部分正文'), '已收到的正文落链不撤')
})

test('S93-9 停顿错误面：kind=stream-stalled + retryable=true（网络抖动可重试）', async () => {
  const log = new SessionLog('s93-stalled')
  log.append('user', 'user', 'T1', 'hi')
  const core = coreWith('fake-stalled', [[
    { delta: 'a' },
    { finishReason: 'error', error: { code: 'B080001', message: '流停顿——连续 120000ms 无数据（本地中止）', kind: 'stream-stalled' } },
  ]])
  const result = await runTurn({
    log, turnId: 'T1',
    model: () => chatStep({ core, log, turnId: 'T1', model: 'm1', tools: [] }),
    tools: new Map<string, ToolDef>(),
  })
  assert.equal(result.reason, 'error')
  const meta = turnEndMeta(log, 'T1')!
  assert.equal(meta.kind, 'stream-stalled')
  assert.match(String(meta.detail), /CAR-E-LLM-TIMEOUT/)
  assert.equal(meta.retryable, true)
})

// ==================== 池装配透传 ====================

test('S93-10 池装配透传 idleMs / timeoutMs：池成员同样停顿判到 stream-stalled', async () => {
  const srv = await sseServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
  })
  try {
    const { adapter } = assembleModelPool({
      pool: { endpoints: [{ id: 'ep-1', baseUrl: `http://127.0.0.1:${srv.port}/v1`, model: 'm', adapterId: 'openai-compat' }], probe: { enabled: false } },
      retries: 0, firstByteMs: 5_000, timeoutMs: 5_000, idleMs: 150,
    })
    const chunks = await collect(adapter.chat(BASE_REQ))
    assert.equal(chunks.at(-1)!.error?.kind, 'stream-stalled')
  } finally { await srv.close() }
})

// ==================== 配置缝 ====================

test('S93-11 配置缝 llm.timeoutMs / llm.idleMs：正整数解析 + mergeLlmConfig 透传；0 / 负数 / 非整数 / 字符串显式拒', () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-s93-cfg-'))
  try {
    const cfg = (llm: Record<string, unknown>) => {
      const p = join(dir, 'car.config.json')
      writeFileSync(p, JSON.stringify({ llm }))
      return loadCarConfig({ explicitPath: p })
    }
    const ok = cfg({ baseUrl: 'https://x.example', model: 'm', timeoutMs: 300_000, idleMs: 120_000 })
    assert.equal(ok.error, undefined)
    assert.deepEqual([ok.config.llm?.timeoutMs, ok.config.llm?.idleMs], [300_000, 120_000])
    const merged = mergeLlmConfig({}, ok.config, {})
    assert.deepEqual([merged.timeoutMs, merged.idleMs], [300_000, 120_000], 'mergeLlmConfig 透传（cli / 桌面共用）')
    const none = cfg({ baseUrl: 'https://x.example', model: 'm' })
    assert.deepEqual([none.config.llm?.timeoutMs, none.config.llm?.idleMs], [undefined, undefined], '缺省 = 键缺席（适配器 120s / 停顿关）')
    for (const [key, bad] of [['timeoutMs', 0], ['timeoutMs', -5], ['timeoutMs', 1.5], ['timeoutMs', '300'], ['idleMs', 0], ['idleMs', -1], ['idleMs', 'abc']] as const) {
      const r = cfg({ [key]: bad })
      assert.ok(r.error, `${key}=${String(bad)} 必须显式拒`)
      assert.match(r.error!, new RegExp(`llm\\.${key}`), '错误指到键位')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('S93-12 接线静态门：cli 把 llm.timeoutMs / llm.idleMs 交给适配器与池装配；两族适配器缺省值不变（120s / 首字节 30s / idle 关）', () => {
  const cli = readFileSync(join(import.meta.dirname, '..', 'src', 'cli.ts'), 'utf8')
  assert.match(cli, /timeoutMs: llm\.timeoutMs/, '单端点 / 池装配透传 timeoutMs')
  assert.match(cli, /idleMs: llm\.idleMs/, '单端点 / 池装配透传 idleMs')
  assert.equal((cli.match(/timeoutMs: llm\.timeoutMs/g) ?? []).length, 3, '三个装配点全透传 timeoutMs（池 1 + anthropic 1 + openai 1）')
  assert.equal((cli.match(/idleMs: llm\.idleMs/g) ?? []).length, 3, '三个装配点全透传 idleMs')
  const llmSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'runtime-core', 'llm.ts'), 'utf8')
  assert.equal((llmSrc.match(/opts\.timeoutMs \?\? 120_000/g) ?? []).length, 2, '两族缺省 120s 不变（compat 线）')
  assert.equal((llmSrc.match(/opts\.firstByteMs \?\? 30_000/g) ?? []).length, 2, '两族首字节缺省 30s 不变')
  assert.doesNotMatch(llmSrc, /idleMs \?\?/, 'idleMs 无缺省值——键缺席 = 停顿判定关（行为与 1.27.7 逐字节一致）')
})
