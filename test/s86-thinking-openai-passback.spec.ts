/**
 * 1.27.2 · D-A2b openai 形 thinking 回传（S86）
 *
 * 背景：DeepSeek 官方 enforce 契约——thinking 模式下历史 assistant(tool_calls) 消息必须带
 * reasoning_content 回传（HTTP 400 "The `reasoning_content` in the thinking mode must be
 * passed back to the API"，2026-11-30 桌面真实使用实锤：主链 T3 工具 12 续跑 + 子链 ark/sess
 * 三 turn 同因 transport-4xx 重试耗尽 → 用户视角「卡住」僵尸）。1.22（D-A2）落 wire 捕获时
 * 投影回传面登记缺口「enforce 契约网关真出现时另立项」（llm.ts 注记）——本批兑现。
 *
 * 覆盖：
 *  - s86a：toOpenAI 回传——单块三元组 → reasoning_content；blocks 多块依序 join（redacted 跳过）；
 *    单块 redacted → 键缺席；无 thinking = 键缺席逐字节（1.20 兼容线，D-T5 golden 不动）
 *  - s86b：E2E DeepSeek 契约假网关——续轮缺 reasoning_content → 400 同文复现（chatStep
 *    providerUnreachable）；有 → 两轮工具环全通
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createOpenAICompatAdapter, RuntimeCore } from '../src/runtime-core/llm.ts'
import { chatStep } from '../src/runtime-core/chatStep.ts'
import { CredentialService } from '../src/runtime-core/credentials.ts'
import { SessionLog } from '../src/session/log.ts'
import { Context } from '../src/kernel/context.ts'

async function drain(it: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = []
  for await (const c of it) out.push(c)
  return out
}

function sseResponse(text: string): Response {
  const enc = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(enc.encode(text)); c.close() },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const dataLine = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`
const openaiSse = (deltas: object[]) => deltas.map(dataLine).join('') + 'data: [DONE]\n\n'

const TEXT_STREAM = (text: string) => openaiSse([
  { choices: [{ delta: { content: text }, index: 0 }] },
  { choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] },
])

/** thinking + tool_call 全形态流（DeepSeek 官方形态：reasoning_content → tool_calls → finish） */
const THINKING_TOOLCALL_STREAM = (o: { reasoning: string; id: string; name: string; args: string }) => openaiSse([
  { choices: [{ delta: { reasoning_content: o.reasoning }, index: 0 }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: o.id, type: 'function', function: { name: o.name, arguments: o.args } }] }, index: 0 }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls', index: 0 }] },
])

function coreWith(fetchImpl: typeof fetch): RuntimeCore {
  const cred = new CredentialService({ keychainReader: () => null })
  const core = new RuntimeCore(cred)
  core.bindContext(new Context())
  core.registerLlmAdapter(createOpenAICompatAdapter({ baseUrl: 'https://api.test', fetchImpl }), { default: true })
  return core
}

// ==================== s86a：toOpenAI 回传 ====================

test('S86a: toOpenAI——单块三元组/blocks 双形态回传 reasoning_content；redacted 跳过；无 thinking 键缺席逐字节', async () => {
  const seen: RequestInit[] = []
  const adapter = createOpenAICompatAdapter({ baseUrl: 'https://api.test', fetchImpl: (async (_u: string | URL, init?: RequestInit) => {
    seen.push(init!)
    return sseResponse(TEXT_STREAM('done'))
  }) as typeof fetch })
  const chat = (messages: unknown[]) => drain(adapter.chat({ model: 'm', messages: messages as never, tools: [] }))

  // 单块三元组（1.21 形态——chatStep 投影附加面）
  await chat([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: { toolCall: { id: 'call_1', tool: 'f', args: { a: 1 } }, thinking: { text: '推理过程' } } },
    { role: 'toolResult', content: { id: 'call_1', result: 'r' } },
  ])
  assert.deepEqual(JSON.parse(seen[0]!.body as string).messages[1], {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
    reasoning_content: '推理过程',
  }, '单块三元组 → reasoning_content 回传（DeepSeek enforce 形态）')

  // blocks 多块（1.22 形态）——依序 join，redacted 跳过
  await chat([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: { toolCall: { id: 'call_2', tool: 'g', args: {} }, thinking: { blocks: [{ text: '块一' }, { text: '密文块', redacted: true }, { text: '块二' }] } } },
    { role: 'toolResult', content: { id: 'call_2', result: 'r' } },
  ])
  const b2 = JSON.parse(seen[1]!.body as string).messages[1]
  assert.equal(b2.reasoning_content, '块一块二', 'blocks 依序 join + redacted 跳过')

  // 单块 redacted → 键缺席（anthropic 密文形态 openai 无对应语义，禁传）
  await chat([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: { toolCall: { id: 'call_3', tool: 'h', args: {} }, thinking: { text: 'R-DATA', redacted: true } } },
    { role: 'toolResult', content: { id: 'call_3', result: 'r' } },
  ])
  assert.equal('reasoning_content' in JSON.parse(seen[2]!.body as string).messages[1], false, '单块 redacted → 键缺席')

  // 无 thinking → 键缺席逐字节（1.20 兼容线，D-T5 golden 不动）
  await chat([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: { toolCall: { id: 'call_4', tool: 'i', args: {} } } },
    { role: 'toolResult', content: { id: 'call_4', result: 'r' } },
  ])
  assert.deepEqual(JSON.parse(seen[3]!.body as string).messages[1], {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'call_4', type: 'function', function: { name: 'i', arguments: '{}' } }],
  }, '无 thinking = 键缺席（字节兼容）')
})

// ==================== s86b：E2E DeepSeek 契约假网关 ====================

test('S86b: E2E——DeepSeek 契约假网关：续轮缺 reasoning_content → 400 同文复现；有 → 两轮工具环全通', async () => {
  let sawMissing400 = false
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown; reasoning_content?: unknown }> }
      const hasToolMsg = parsed.messages.some(m => m.role === 'tool')
      if (hasToolMsg) {
        const hasReasoning = parsed.messages.some(m => m.role === 'assistant' && typeof m.reasoning_content === 'string' && m.reasoning_content.length)
        if (!hasReasoning) {
          sawMissing400 = true
          res.writeHead(400, { 'content-type': 'application/json', connection: 'close' })
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'The `reasoning_content` in the thinking mode must be passed back to the API.' } }))
          return
        }
      }
      const isContinuation = hasToolMsg
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.end(isContinuation ? TEXT_STREAM('全部完成') : THINKING_TOOLCALL_STREAM({ reasoning: '推理中', id: 'call_e2e', name: 'echo_tool', args: '{"v":1}' }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try {
    const core = coreWith(((url: string | URL, init?: RequestInit) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, init)) as typeof fetch)
    const log = new SessionLog('S-s86')
    // T1：user → reasoning_content+tool_call 流落链（thinking 事件落链——1.22 捕获面）
    log.append('user', 'user', 'T1', '帮我查')
    const r1 = await chatStep({ core, log, turnId: 'T1', model: 'm', tools: [{ name: 'echo_tool', description: 'x', parameters: { type: 'object' }, declaredSideEffect: 'readonly' }] })
    assert.equal(r1.stopReason, 'toolUse')
    assert.equal(log.events.filter(e => e.kind === 'thinking').length, 1, 'thinking 事件落链（1.22 捕获面）')
    log.append('model', 'toolCall', 'T1', r1.toolCalls![0]!)
    log.append('plugin', 'toolResult', 'T1', { id: r1.toolCalls![0]!.id, result: { ok: true } })
    // T2：续轮——假网关 enforce reasoning_content 回传；修复后 200 全通
    log.append('user', 'user', 'T2', '继续')
    const r2 = await chatStep({ core, log, turnId: 'T2', model: 'm', tools: [] })
    assert.equal(r2.stopReason, 'stop')
    assert.equal(r2.text, '全部完成')
    assert.equal(sawMissing400, false, 'reasoning_content 回传在场——DeepSeek 契约未触发 400')

    // 反向复现（2026-11-30 桌面实锤形态）：1.27.1 时代投影（toolCall 消息无 reasoning_content）
    // → 续轮 400 → providerUnreachable
    const log2 = new SessionLog('S-s86-neg')
    log2.append('user', 'user', 'T1', '帮我查')
    log2.append('model', 'toolCall', 'T1', { id: 'call_e2e', tool: 'echo_tool', args: { v: 1 } })
    log2.append('plugin', 'toolResult', 'T1', { id: 'call_e2e', result: { ok: true } })
    log2.append('user', 'user', 'T2', '继续')
    await assert.rejects(
      () => chatStep({ core, log: log2, turnId: 'T2', model: 'm', tools: [] }),
      (e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        return msg.includes('400') && msg.includes('reasoning_content')
      },
      '缺 reasoning_content 回传 → 假网关 400 → providerUnreachable（桌面 2026-11-30 实锤复现）',
    )
    assert.equal(sawMissing400, true, '反向场景确实触发了网关 400')
  } finally {
    server.close()
  }
})
