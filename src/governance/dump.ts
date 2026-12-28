/**
 * F14 · 治理视图（M2-S9）：配置树 dump + 事件产消图
 *
 * 口径（M2演进规划 F14 / PRD P1-7）：
 *  - 配置树：装配快照（插件/依赖/服务/副作用计数）——来自 Context.governanceSnapshot()；
 *  - 事件产消图：@mode 事件目录 × handlerChain（F11 priority 治理视图）——生产者=dispatch 点、
 *    消费者=on 注册（label+priority，按实际执行序）；未声明事件在 F7 契约层已被禁止，此图即最终事实；
 *  - 输出为纯数据结构（可 JSON 序列化落盘），供 `car governance dump` CLI（S10）与文档生成。
 */
import type { Context } from '../kernel/context.ts'
import type { EventBus } from '../kernel/events.ts'
import { createHash } from 'node:crypto'
import { redact } from '../runtime-core/redaction.ts'

export interface AssemblyTree {
  plugins: { name: string; inject: string[]; state: string; effects: number; effectLabels: string[]; provides: string[] }[]
  services: { name: string; provider: string }[]
  pending: string[]
}

export function dumpAssembly(ctx: Context): AssemblyTree {
  return ctx.governanceSnapshot() as AssemblyTree
}

export interface EventGraphEdge { event: string; mode: string; direction: 'producer' | 'consumer'; detail: string }

/** 事件产消图：目录内每个事件 → 模式（生产语义）+ 处理器链（消费视图） */
export function dumpEventGraph(bus: EventBus, declared: Map<string, { mode: string }>): {
  events: { event: string; mode: string; consumers: { label: string; priority: number }[] }[]
  edges: EventGraphEdge[]
} {
  const events: { event: string; mode: string; consumers: { label: string; priority: number }[] }[] = []
  const edges: EventGraphEdge[] = []
  for (const [event, { mode }] of declared) {
    const consumers = bus.handlerChain(event)
    events.push({ event, mode, consumers })
    edges.push({ event, mode, direction: 'producer', detail: `dispatch(${mode}) at declared site（@mode 契约机器校验）` })
    for (const c of consumers) {
      edges.push({ event, mode, direction: 'consumer', detail: `${c.label} (priority=${c.priority})` })
    }
  }
  return { events, edges }
}

// ── H2-2（清单 C 组 · Harness²）：harness 现态只读投影 ──────────────────────────────
// 内核侧只读导出，桌面只做展示；不开自改。指纹 = 规范化 JSON（键序排序）的 sha256（禁估算 / 禁 tokenizer）。
// 全部文本字段过 redact（提示与工具描述可能含密钥面，K-FS-4）；prompt 组只出来源与指纹，不导出原文（Q-H2-2）。
// 空态零漂移：不传 opts 时输出与 dumpAssembly 逐字节等价（新增键缺席而非 null）。

export interface HarnessPromptInput { source: string; text: string }
export interface HarnessToolInput { name: string; sideEffect?: string; description?: string }
export interface HarnessSurfaceInput {
  prompt?: HarnessPromptInput
  tools?: HarnessToolInput[]
  authz?: { capabilities?: string[]; rules?: unknown }
  memory?: { budgetChars?: number; entryCount?: number; indexDrift?: number }
  subagents?: { types?: string[] }
  policy?: { compaction?: unknown; continuation?: unknown }
}
export interface HarnessSurface {
  plugins: AssemblyTree['plugins']
  services: AssemblyTree['services']
  pending: string[]
  prompt?: { source: string; fingerprint: string; redactedCount: number }
  tools?: { name: string; sideEffect: string; fingerprint: string; redactedCount: number }[]
  authz?: { capabilities: string[]; fingerprint: string }
  memory?: { budgetChars: number; entryCount: number; indexDrift: number }
  subagents?: { types: string[] }
  policy?: { compactionFingerprint: string | null; continuationFingerprint: string | null }
  redactedCount?: number
}

/** 键序排序的稳定 JSON（指纹规范化——同配置两次导出指纹相同） */
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = sortKeys((v as Record<string, unknown>)[k])
    return out
  }
  return v
}
function fingerprint(v: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortKeys(v))).digest('hex')
}

/** harness 现态只读投影：装配快照 + 六组 harness 面（prompt/tools/authz/memory/subagents/policy）。纯函数、只读、可 JSON 序列化。 */
export function dumpHarnessSurface(ctx: Context, opts?: HarnessSurfaceInput): HarnessSurface {
  const base = ctx.governanceSnapshot() as AssemblyTree
  const surface: HarnessSurface = { plugins: base.plugins, services: base.services, pending: base.pending }
  if (!opts) return surface
  let redactedCount = 0
  if (opts.prompt) {
    const r = redact(opts.prompt.text)
    redactedCount += r.redactedCount
    surface.prompt = { source: opts.prompt.source, fingerprint: fingerprint({ source: opts.prompt.source, text: r.redacted }), redactedCount: r.redactedCount }
  }
  if (opts.tools) {
    surface.tools = opts.tools.map((t) => {
      const sideEffect = t.sideEffect ?? 'unknown'
      const r = redact(t.description ?? '')
      redactedCount += r.redactedCount
      return { name: t.name, sideEffect, fingerprint: fingerprint({ name: t.name, sideEffect, description: r.redacted }), redactedCount: r.redactedCount }
    })
  }
  if (opts.authz) {
    const capabilities = [...(opts.authz.capabilities ?? [])].sort()
    surface.authz = { capabilities, fingerprint: fingerprint({ capabilities: opts.authz.capabilities ?? [], rules: opts.authz.rules ?? null }) }
  }
  if (opts.memory) {
    surface.memory = { budgetChars: opts.memory.budgetChars ?? 0, entryCount: opts.memory.entryCount ?? 0, indexDrift: opts.memory.indexDrift ?? 0 }
  }
  if (opts.subagents) {
    surface.subagents = { types: [...(opts.subagents.types ?? [])].sort() }
  }
  if (opts.policy) {
    surface.policy = {
      compactionFingerprint: opts.policy.compaction !== undefined ? fingerprint(opts.policy.compaction) : null,
      continuationFingerprint: opts.policy.continuation !== undefined ? fingerprint(opts.policy.continuation) : null,
    }
  }
  if (redactedCount > 0) surface.redactedCount = redactedCount
  return surface
}
