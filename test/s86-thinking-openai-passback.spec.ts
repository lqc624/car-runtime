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
 *
 * 1.27.5 校正（D-A2d / S90，2026-12-06 线上实证）：本文件对「T1-T5 续轮 400」的归因——「纯壳
 * assistant(tool_calls) 消息缺 reasoning_content 即 400」——与链上事实不符：同会话纯壳单调用轮
 * （含裸消息）续轮全部 200；7 次 400 全部发生在**带 thinking 的并行响应**之后。真实成因是一次响应被
 * 拆成多条 assistant 消息重放（见 s90 头注）。占位机制保留（无害），s86d 的拆分断言已改为完整重放。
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
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown; tool_calls?: unknown; reasoning_content?: unknown }> }
      const hasToolMsg = parsed.messages.some(m => m.role === 'tool')
      if (hasToolMsg) {
        // 1.27.3 严格化：每条 assistant(tool_calls) 消息都必须带 reasoning_content（在场性校验）。
        // 1.27.5 校正：在场性并非线上 400 的成因（纯壳单调用轮裸消息续轮实测 200）——成因是并行
        // 响应的拆分重放；本网关保留在场性校验作为下限，s86d 另加完整重放校验
        const bad = parsed.messages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls) && !(typeof m.reasoning_content === 'string' && m.reasoning_content.length))
        if (bad) {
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
  const seenBodies: string[] = []
  try {
    const core = coreWith(((url: string | URL, init?: RequestInit) => { seenBodies.push(String(init!.body)); return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, init) }) as typeof fetch)
    const log = new SessionLog('S-s86')
    // T1：user → reasoning_content+tool_call 流落链（thinking 事件落链——1.22 捕获面）
    log.append('user', 'user', 'T1', '帮我查')
    const r1 = await chatStep({ core, log, turnId: 'T1', model: 'deepseek-ai/deepseek-v4-flash', tools: [{ name: 'echo_tool', description: 'x', parameters: { type: 'object' }, declaredSideEffect: 'readonly' }] })
    assert.equal(r1.stopReason, 'toolUse')
    assert.equal(log.events.filter(e => e.kind === 'thinking').length, 1, 'thinking 事件落链（1.22 捕获面）')
    log.append('model', 'toolCall', 'T1', r1.toolCalls![0]!)
    log.append('plugin', 'toolResult', 'T1', { id: r1.toolCalls![0]!.id, result: { ok: true } })
    // T2：续轮——假网关 enforce reasoning_content 回传；修复后 200 全通
    log.append('user', 'user', 'T2', '继续')
    const r2 = await chatStep({ core, log, turnId: 'T2', model: 'deepseek-ai/deepseek-v4-flash', tools: [] })
    assert.equal(r2.stopReason, 'stop')
    assert.equal(r2.text, '全部完成')
    assert.equal(sawMissing400, false, 'reasoning_content 回传在场——DeepSeek 契约未触发 400')

    // 1.27.3 投影占位（2026-11-30 T4 实证 v4-flash 自适应思考：部分轮无 reasoning 输出但网关
    // enforce 不分轮）——「toolCall 落链而无 thinking 事件」场景投影注入显式占位，wire 不再裸缺
    // reasoning_content（原反向 400 形态已被占位兜底——改断言占位在场）
    const log2 = new SessionLog('S-s86-neg')
    log2.append('user', 'user', 'T1', '帮我查')
    log2.append('model', 'toolCall', 'T1', { id: 'call_e2e', tool: 'echo_tool', args: { v: 1 } })
    log2.append('plugin', 'toolResult', 'T1', { id: 'call_e2e', result: { ok: true } })
    log2.append('user', 'user', 'T2', '继续')
    const r3 = await chatStep({ core, log: log2, turnId: 'T2', model: 'deepseek-ai/deepseek-v4-flash', tools: [] })
    assert.equal(r3.stopReason, 'stop', '占位兜底——无思考轮的 toolCall 消息不再触发 enforce 400')
    const negMsgs = JSON.parse(seenBodies[2]!).messages as Array<{ role: string; reasoning_content?: string }>
    const negAsst = negMsgs.find(m => m.role === 'assistant' && Array.isArray((m as { tool_calls?: unknown }).tool_calls))
    assert.ok(typeof negAsst?.reasoning_content === 'string' && negAsst.reasoning_content.length > 0, '占位 thinking → reasoning_content 在场（网关校验通过）')
  } finally {
    server.close()
  }
})

// ==================== s86c：parallel tool use 段折叠（1.27.3 / D-A2c） ====================

test('S86c: toOpenAI 段折叠——连续 toolCall 折叠单条 tool_calls 数组；toolResult 打断分段；单条段字节不变', async () => {
  const seen: RequestInit[] = []
  const adapter = createOpenAICompatAdapter({ baseUrl: 'https://api.test', fetchImpl: (async (_u: string | URL, init?: RequestInit) => {
    seen.push(init!)
    return sseResponse(TEXT_STREAM('done'))
  }) as typeof fetch })
  const chat = (messages: unknown[]) => drain(adapter.chat({ model: 'm', messages: messages as never, tools: [] }))

  // 两条相邻 assistant+toolCall（同轮 parallel tool use，thinking 在段首）→ 折叠单条
  await chat([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: { toolCall: { id: 'call_a', tool: 'f', args: { a: 1 } }, thinking: { text: '同轮推理' } } },
    { role: 'assistant', content: { toolCall: { id: 'call_b', tool: 'g', args: {} } } },
    { role: 'toolResult', content: { id: 'call_a', result: 'r1' } },
    { role: 'toolResult', content: { id: 'call_b', result: 'r2' } },
  ])
  const msgs1 = JSON.parse(seen[0]!.body as string).messages
  const asst = msgs1.filter((m: { role: string }) => m.role === 'assistant')
  assert.equal(asst.length, 1, '同轮两条 toolCall 折叠为一条 assistant 消息')
  assert.deepEqual(asst[0].tool_calls, [
    { id: 'call_a', type: 'function', function: { name: 'f', arguments: '{"a":1}' } },
    { id: 'call_b', type: 'function', function: { name: 'g', arguments: '{}' } },
  ], '折叠后 tool_calls 数组两元素')
  assert.equal(asst[0].reasoning_content, '同轮推理', '段首 thinking → 折叠消息 reasoning_content（v4 enforce 全覆盖）')

  // toolResult 打断分段——下一段不并入前段（thinking 各段独立）
  await chat([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: { toolCall: { id: 'c1', tool: 'f', args: {} }, thinking: { text: '轮一推理' } } },
    { role: 'toolResult', content: { id: 'c1', result: 'r' } },
    { role: 'assistant', content: { toolCall: { id: 'c2', tool: 'h', args: {} }, thinking: { text: '轮二推理' } } },
    { role: 'toolResult', content: { id: 'c2', result: 'r' } },
  ])
  const msgs2 = JSON.parse(seen[1]!.body as string).messages
  const asst2 = msgs2.filter((m: { role: string }) => m.role === 'assistant')
  assert.equal(asst2.length, 2, 'toolResult 打断后两段各自独立')
  assert.equal(asst2[0].reasoning_content, '轮一推理')
  assert.equal(asst2[1].reasoning_content, '轮二推理', '各段 reasoning_content 不串')

  // thinking 在段尾（段首缺失）→ 段尾 thinking 传播给整段
  await chat([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: { toolCall: { id: 'x1', tool: 'f', args: {} } } },
    { role: 'assistant', content: { toolCall: { id: 'x2', tool: 'g', args: {} }, thinking: { text: '尾段推理' } } },
  ])
  const msgs3 = JSON.parse(seen[2]!.body as string).messages
  const asst3 = msgs3.find((m: { role: string }) => m.role === 'assistant')
  assert.equal(asst3.reasoning_content, '尾段推理', '段内首个出现的 thinking 覆盖整段')

  // 单条段（无折叠发生）wire 字节 = 1.27.2 形态（D-T5 golden 兼容线）
  await chat([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: { toolCall: { id: 'solo', tool: 'f', args: { k: 1 } } } },
  ])
  assert.deepEqual(JSON.parse(seen[3]!.body as string).messages[1], {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'solo', type: 'function', function: { name: 'f', arguments: '{"k":1}' } }],
  }, '单条段无折叠——wire 与 1.27.2 逐字节一致')
})

// ==================== s86d：E2E multi-tool-call（1.27.3 / D-A2c → 1.27.5 / D-A2d） ====================

test('S86d: E2E——parallel tool use（1 reasoning + 2 tool_calls 轮，真实交错链含授权留痕）续轮重放为单条 assistant 消息', async () => {
  let sawMissing400 = false
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string; reasoning_content?: unknown }> }
      const hasToolMsg = parsed.messages.some(m => m.role === 'tool')
      if (hasToolMsg) {
        // 1.27.5（D-A2d / S90）：「完整重放」——本网关发出的那次响应（reasoning「平行推理」+ mc_1/mc_2）
        // 必须重放为一条 assistant(tool_calls) 消息（两 id 保序 + 该 reasoning_content）。
        // 旧校验只查 reasoning_content 在场性，且旧断言认可「2 条独立消息」的拆分形态——
        // 线上实测（2026-12-06 S-mx31w2if）该拆分形态被网关以同文 400 拒绝（见 S90 头注）。
        const holders = parsed.messages.filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some(c => c.id === 'mc_1' || c.id === 'mc_2'))
        const intact = holders.length === 1
          && holders[0]!.tool_calls.map(c => c.id).join(',') === 'mc_1,mc_2'
          && holders[0]!.reasoning_content === '平行推理'
        const bad = !intact || parsed.messages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls) && !(typeof m.reasoning_content === 'string' && m.reasoning_content.length))
        if (bad) {
          sawMissing400 = true
          res.writeHead(400, { 'content-type': 'application/json', connection: 'close' })
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'The `reasoning_content` in the thinking mode must be passed back to the API.' } }))
          return
        }
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.end(hasToolMsg ? TEXT_STREAM('完成') : openaiSse([
        { choices: [{ delta: { reasoning_content: '平行推理' }, index: 0 }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'mc_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] }, index: 0 }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, id: 'mc_2', type: 'function', function: { name: 'g', arguments: '{}' } }] }, index: 0 }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls', index: 0 }] },
      ]))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  const seenBodies: string[] = []
  try {
    const core = coreWith(((url: string | URL, init?: RequestInit) => { seenBodies.push(String(init!.body)); return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, init) }) as typeof fetch)
    const log = new SessionLog('S-s86-multi')
    log.append('user', 'user', 'T1', '查两个')
    const r1 = await chatStep({ core, log, turnId: 'T1', model: 'deepseek-ai/deepseek-v4-flash', tools: [{ name: 'f', description: 'x', parameters: { type: 'object' }, declaredSideEffect: 'readonly' }, { name: 'g', description: 'y', parameters: { type: 'object' }, declaredSideEffect: 'readonly' }] })
    assert.equal(r1.stopReason, 'toolUse')
    assert.equal(r1.toolCalls!.length, 2, 'parallel tool use 两调用')
    assert.equal(log.events.filter(e => e.kind === 'thinking').length, 1, '1 段 thinking 落链')
    // 真实 runTurn 口径（1.24.2 F5 实锤 + 1.27.5 S90 线上实证）：parallel tool use 逐执行逐落链——
    // 交错形态 tc → [授权决策留痕 turnId=authz:…] → [授权通过中间记录] → tr → tc → …。
    // 1.27.5 前本夹具缺授权留痕（兄弟调用因此拿到重放 thinking）；真实链上拿到的是占位，
    // 且一次响应被拆成多条 assistant 消息——v4 网关 400（S90 头注）。
    const [c1, c2] = r1.toolCalls! as [{ id: string }, { id: string }]
    for (const c of [c1, c2]) {
      log.append('model', 'toolCall', 'T1', c)
      const authorizationId = `S-s86-multi:rule:${c.id}`
      log.append('runtime', 'turnEnd', `authz:${authorizationId}`, { authorizationId, decision: 'APPROVED', decidedBy: 'policy', degraded: false }, { reason: 'rule allow' })
      log.append('runtime', 'toolResult', 'T1', { id: c.id, error: 'authorization-denied', granted: true, mode: 'confirm' })
      log.append('plugin', 'toolResult', 'T1', { id: c.id, result: { ok: c.id } })
    }
    // T2 续轮——拆分形态（旧投影：2 条 assistant 消息、第二条带占位）下完整重放网关必 400；归并后全通
    log.append('user', 'user', 'T2', '继续')
    const r2 = await chatStep({ core, log, turnId: 'T2', model: 'deepseek-ai/deepseek-v4-flash', tools: [] })
    assert.equal(r2.stopReason, 'stop')
    assert.equal(r2.text, '完成')
    assert.equal(sawMissing400, false, '一次响应重放为单条 assistant(tool_calls) 消息——完整重放校验未触发 400')
    // 1.27.5 wire 断言（交错真实形态归并）：1 条 assistant(tool_calls) 消息，两 tool_calls 保序 + 该响应 reasoning_content
    const t2msgs = JSON.parse(seenBodies[1]!).messages as Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string; reasoning_content?: string }>
    const t2asst = t2msgs.filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls))
    assert.equal(t2asst.length, 1, '一次响应一条 assistant(tool_calls) 消息（不拆分）')
    assert.deepEqual(t2asst[0]!.tool_calls!.map(c => c.id), ['mc_1', 'mc_2'], 'tool_calls 两元素保序')
    assert.equal(t2asst[0]!.reasoning_content, '平行推理', '该响应 reasoning_content 随消息回传（非占位）')
    const at = t2msgs.indexOf(t2asst[0]!)
    assert.deepEqual(t2msgs.slice(at + 1, at + 3).map(m => [m.role, m.tool_call_id]), [['tool', 'mc_1'], ['tool', 'mc_2']], '两条 tool 消息紧随其后')
  } finally {
    server.close()
  }
})
