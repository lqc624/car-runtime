/**
 * 工具配对 · 调用代次（1.27.4 · S-08 / 2026-12-04 内核与桌面端会话交互复核）
 *
 * 单点规则——投影（log.ts deriveMessages）/ 恢复（loop/recover.ts）/ 结算（loop/settlement.ts）/
 * 压缩（session/compact.ts toolPairIntegrity）与宿主对账面（桌面 reconciliation）共用，
 * 禁各写一套（漂移实锤：四处曾各按「全局 id → lastSeq / Set」配对）。
 *
 * 缺口（复核复现 `cross-turn-duplicate-tool-id`）：按全局 id 配对时，同 id 跨回合重号会让
 * 投影只剩最后一代的结果（前一代 toolCall 无结果——provider 重复 id / 缺结果拒绝面），恢复层
 * 又因前一代的旧结果而跳过对本代的合成补记。另有授权通过留痕被当成结果：批准后出结果前
 * 崩溃的调用不补 recovered 结果、结算不标结果不明（批 B 宿主重启用例撞出）。
 *
 * 口径：
 *  - **代次**：每条带字符串 id 的 toolCall 开启一个新代次；一条 toolResult 归入**其之前最近的
 *    同 id 代次**（不论该代次是否已有结果——同一代次内保持 1.6-S1 last-wins：授权中间记录与
 *    最终结果并存时投影后者；代次结束后迟到的同 id 结果仍归入该代次——单代次链逐字节不变）。
 *    合法跨回合结果（toolCall 在前一回合、结果落在后一回合）照常配对（s50-5）。
 *  - **终局记录**：代次内最后一条「非授权通过留痕」的结果（plugin 执行结果 / 拒绝留痕
 *    granted:false / aborted-before-dispatch / recovered / unknown tool / 熔断不派发）。
 *    `{error:'authorization-denied', granted:true}` 是中间记录——不是结果：仅凭它代次仍属未配对。
 *  - **纯孤儿结果**（出现在同 id 首个调用之前、无代次可归）：由消费方按 1.6-S1 前缀内
 *    last-wins 自行处理（投影兼容线），不进入代次账。
 *  - 无字符串 id 的调用 / 结果不参与配对（golden ④「id 缺席不收敛」兼容线）。
 */
import type { SessionEvent } from './log.ts'

export interface ToolCallGeneration {
  /** 调用 id（toolCall.payload.id 原样） */
  id: string
  /** 开启本代次的 toolCall 事件 */
  call: SessionEvent
  /** 归入本代次的结果事件（链序——含授权中间记录） */
  results: SessionEvent[]
  /** 终局记录（results 中最后一条非授权通过留痕者）；缺席 = 本代次未配对 */
  final?: SessionEvent
}

export interface ToolPairing {
  /** 全部代次（按 toolCall seq 序） */
  generations: ToolCallGeneration[]
  /** toolCall seq → 代次（仅带字符串 id 的调用） */
  byCallSeq: Map<number, ToolCallGeneration>
  /** toolResult seq → 归入的代次（纯孤儿结果无条目） */
  resultOwner: Map<number, ToolCallGeneration>
}

function idOf(e: SessionEvent): string | undefined {
  const id = (e.payload as { id?: unknown } | null)?.id
  return typeof id === 'string' ? id : undefined
}

/** 授权通过留痕（内核授权门「先落日志后放行」的中间记录——不是工具结果） */
export function isAuthzPassTrace(e: SessionEvent): boolean {
  const p = (e.payload ?? {}) as Record<string, unknown>
  return p.error === 'authorization-denied' && p.granted === true
}

/** 调用代次配对（纯函数——对给定事件序列一次性扫描；前缀序列独立成立） */
export function pairToolCalls(events: readonly SessionEvent[]): ToolPairing {
  const generations: ToolCallGeneration[] = []
  const byCallSeq = new Map<number, ToolCallGeneration>()
  const resultOwner = new Map<number, ToolCallGeneration>()
  const latestById = new Map<string, ToolCallGeneration>()
  for (const e of events) {
    if (e.kind === 'toolCall') {
      const id = idOf(e)
      if (id === undefined) continue
      const g: ToolCallGeneration = { id, call: e, results: [] }
      generations.push(g)
      byCallSeq.set(e.seq, g)
      latestById.set(id, g)
    } else if (e.kind === 'toolResult') {
      const id = idOf(e)
      if (id === undefined) continue
      const g = latestById.get(id)
      if (!g) continue // 纯孤儿结果（同 id 首个调用之前）
      g.results.push(e)
      resultOwner.set(e.seq, g)
    }
  }
  for (const g of generations) {
    for (let i = g.results.length - 1; i >= 0; i--) {
      if (!isAuthzPassTrace(g.results[i]!)) {
        g.final = g.results[i]!
        break
      }
    }
  }
  return { generations, byCallSeq, resultOwner }
}
