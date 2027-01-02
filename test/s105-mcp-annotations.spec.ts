/**
 * AT-2（AT-Q2 = A，2027-01-02 九篇裁决清单 H21）· MCP annotations → 逐工具副作用分档（S105）
 *
 * 设计：《Agent工具系统借鉴与CAR对照设计-2026-12-31》§5.3 设计契约 + §5.5 验收 1~5（内核网关面）。
 * 现状：tools/list 结果按 CAR 内部顶层 sideEffect 解析——真实 MCP server 发规范 annotations、不发内部字段，
 * 几乎全部塌缩到 write 缺省。本件 = 解析优先级单点 resolveDeclaredSideEffect + destructiveHint 升档透传。
 *
 * 判据：
 *  - 注入用例（核心）：annotations.readOnlyHint=true → declaredSideEffect='readonly'；destructiveHint=true →
 *    'write' + destructiveHint:true；矛盾声明（两者皆 true）→ write 升档优先（fail-closed）；
 *  - 空态零漂移（核心）：无 annotations 的 server——工具定义对象键集与值与 1.31.0 逐字节一致（无 destructiveHint 键）；
 *  - T-22 回归：sideEffect / annotations 俱缺席 → write；不可解析（非对象 / 字符串 "true" / 内部字段垃圾值）→ write；
 *  - 内部字段兼容：有效 sideEffect 优先于 annotations（既有 CAR-aware server 行为不变），destructiveHint 仍透传；
 *  - declaredSideEffect / destructiveHint 不出站：anthropic 出站体 tools 只含 name/description/input_schema；
 *  - 非严格 true 不落键：destructiveHint:false / 缺席 → 无键。
 *
 * 红绿对拍：readOnlyHint 降档 / destructiveHint 升档 / 透传 / 内部字段优先 四条在 HEAD 为红；空态零漂移 / T-22 /
 * 不出站为绿（守卫）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { McpGateway, resolveDeclaredSideEffect, type ClientTransport, type JsonRpcRequest, type JsonRpcResponse } from '../src/mcp/gateway.ts'
import { createAnthropicAdapter } from '../src/runtime-core/llm.ts'
import type { LlmChunk } from '../src/runtime-core/types.ts'

/** 进程内测试通道：tools/list 固定回给定清单；其它方法回空 result */
function fakeTransport(tools: unknown[]): ClientTransport {
  return {
    send: async (req: JsonRpcRequest): Promise<JsonRpcResponse> => ({ jsonrpc: '2.0', id: req.id, result: req.method === 'tools/list' ? { tools } : {} }),
    alive: () => true,
    close: () => {},
  }
}
const register = (tools: unknown[]) => new McpGateway().register({ serverId: 'srv', transport: fakeTransport(tools) })

test('AT-2 注入用例（核心）：readOnlyHint=true → readonly；destructiveHint=true → write + destructiveHint:true', async () => {
  const defs = await register([
    { name: 'read_only', description: 'ro', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    { name: 'destructive', description: 'd', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } },
    { name: 'both_true', description: 'b', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: true } },
  ])
  const by = Object.fromEntries(defs.map(d => [d.name, d]))
  assert.equal(by['read_only']?.declaredSideEffect, 'readonly', '标准只读提示接通降档')
  assert.equal('destructiveHint' in by['read_only']!, false, '只读工具不落 destructiveHint 键')
  assert.equal(by['destructive']?.declaredSideEffect, 'write', '升档信号 → write')
  assert.equal(by['destructive']?.destructiveHint, true, '升档信号透传给宿主决策点')
  assert.equal(by['both_true']?.declaredSideEffect, 'write', '矛盾声明：升档优先于降档（fail-closed）')
  assert.equal(by['both_true']?.destructiveHint, true)
})

test('AT-2 空态零漂移（核心）：无 annotations 的 server——工具定义对象与 1.31.0 形态逐字节一致', async () => {
  const defs = await register([
    { name: 'plain', description: 'p', inputSchema: { type: 'object' } },
    { name: 'legacy_ro', description: 'l', inputSchema: { type: 'object' }, sideEffect: 'readonly' },
    { name: 'legacy_w', description: 'w', inputSchema: { type: 'object' }, sideEffect: 'write' },
    { name: 'no_schema', description: undefined },
  ])
  assert.deepEqual(defs, [
    { serverId: 'srv', name: 'plain', description: 'p', declaredSideEffect: 'write', inputSchema: { type: 'object' } },
    { serverId: 'srv', name: 'legacy_ro', description: 'l', declaredSideEffect: 'readonly', inputSchema: { type: 'object' } },
    { serverId: 'srv', name: 'legacy_w', description: 'w', declaredSideEffect: 'write', inputSchema: { type: 'object' } },
    { serverId: 'srv', name: 'no_schema', description: undefined, declaredSideEffect: 'write', inputSchema: undefined },
  ], '键集 / 键序 / 值逐字节一致（无 destructiveHint 键）')
  assert.equal(JSON.stringify(defs).includes('destructiveHint'), false)
})

test('AT-2 T-22 回归：缺席 / 不可解析一律 write 最高约束；非严格 true 不落键', async () => {
  const defs = await register([
    { name: 'ann_false', annotations: { readOnlyHint: false, destructiveHint: false } },
    { name: 'ann_string', annotations: { readOnlyHint: 'true' } },
    { name: 'ann_d_string', annotations: { destructiveHint: 'true' } },
    { name: 'ann_d_number', annotations: { destructiveHint: 1 } },
    { name: 'ann_garbage', annotations: 'not-an-object' },
    { name: 'ann_null', annotations: null },
    { name: 'side_garbage', sideEffect: 'bogus' },
    { name: 'side_string_ro', sideEffect: 'READONLY' },
    { name: 'ann_empty', annotations: {} },
    { name: 'ann_other_hints', annotations: { idempotentHint: true, openWorldHint: false, title: 'x' } },
  ])
  for (const d of defs) {
    assert.equal(d.declaredSideEffect, 'write', `${d.name} → write`)
    assert.equal('destructiveHint' in d, false, `${d.name} 不落键`)
  }
})

test('AT-2 内部字段兼容：有效 sideEffect 优先于 annotations；destructiveHint 仍透传（升档信号不丢）', async () => {
  const defs = await register([
    { name: 'internal_ro_wins', sideEffect: 'readonly', annotations: { destructiveHint: true } },
    { name: 'internal_w_wins', sideEffect: 'write', annotations: { readOnlyHint: true } },
    { name: 'internal_ro_plus_ro', sideEffect: 'readonly', annotations: { readOnlyHint: true } },
  ])
  const by = Object.fromEntries(defs.map(d => [d.name, d]))
  assert.equal(by['internal_ro_wins']?.declaredSideEffect, 'readonly', 'CAR-aware server 的显式声明优先')
  assert.equal(by['internal_ro_wins']?.destructiveHint, true, '升档信号照常透传（宿主恒逐次人审不受内部字段影响）')
  assert.equal(by['internal_w_wins']?.declaredSideEffect, 'write')
  assert.equal('destructiveHint' in by['internal_w_wins']!, false)
  assert.equal(by['internal_ro_plus_ro']?.declaredSideEffect, 'readonly')
})

test('AT-2 resolveDeclaredSideEffect 纯函数矩阵（优先级：内部 > 升档 > 降档 > write）', () => {
  const m = (t: { sideEffect?: unknown; annotations?: unknown }) => resolveDeclaredSideEffect(t)
  assert.equal(m({}), 'write')
  assert.equal(m({ sideEffect: undefined, annotations: undefined }), 'write')
  assert.equal(m({ sideEffect: 'readonly' }), 'readonly')
  assert.equal(m({ sideEffect: 'write' }), 'write')
  assert.equal(m({ sideEffect: 'readonly', annotations: { destructiveHint: true } }), 'readonly')
  assert.equal(m({ annotations: { readOnlyHint: true } }), 'readonly')
  assert.equal(m({ annotations: { destructiveHint: true } }), 'write')
  assert.equal(m({ annotations: { destructiveHint: true, readOnlyHint: true } }), 'write')
  assert.equal(m({ annotations: { readOnlyHint: 1 } }), 'write', '非布尔不认')
  assert.equal(m({ annotations: { destructiveHint: 'true' } }), 'write')
  assert.equal(m({ annotations: [] }), 'write', '数组（typeof object）无布尔字段 → write')
  assert.equal(m({ annotations: { readOnlyHint: true, destructiveHint: false } }), 'readonly')
})

test('AT-2 declaredSideEffect / destructiveHint 不出站：anthropic 出站体 tools 只含 name/description/input_schema', async () => {
  let body: { tools?: unknown } | undefined
  const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
    body = JSON.parse(init?.body ?? '{}')
    const enc = new TextEncoder()
    const sse = [
      { type: 'message_start', message: { role: 'assistant' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ].map(e => `data: ${JSON.stringify(e)}\n\n`).join('')
    return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(sse)); c.close() } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch
  const adapter = createAnthropicAdapter({ baseUrl: 'https://api.test', fetchImpl })
  const req = {
    model: 'm', messages: [{ role: 'user', content: 'hi' }],
    tools: [
      { name: 'mcp_srv_read_only', description: 'ro', parameters: { type: 'object' }, declaredSideEffect: 'readonly' },
      { name: 'mcp_srv_destructive', description: 'd', parameters: { type: 'object' }, declaredSideEffect: 'write' },
    ],
  } as never
  const out: LlmChunk[] = []
  for await (const c of adapter.chat(req)) out.push(c)
  assert.ok(body, '出站体已捕获')
  assert.deepEqual(body!.tools, [
    { name: 'mcp_srv_read_only', description: 'ro', input_schema: { type: 'object' } },
    { name: 'mcp_srv_destructive', description: 'd', input_schema: { type: 'object' } },
  ], 'wire 无 declaredSideEffect / destructiveHint（F1 脱敏同域不出站）')
  assert.equal(JSON.stringify(body).includes('SideEffect'), false)
  assert.equal(JSON.stringify(body).includes('destructiveHint'), false)
})
