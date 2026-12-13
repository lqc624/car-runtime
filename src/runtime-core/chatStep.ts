/**
 * M8 · SQ-07 模型接入集成（chat → 流式消费 → assistant 落 M7 → ModelStep 交 M4 状态机）
 *
 * 时序对齐（§3.2.M8.4 SQ-07 逐行）：
 *  1. 请求前断言：assertModelVisibleLogged（配合 M7，N1 不变量前置）；
 *  2. 请求消息 = log.deriveMessages() 投影——Model-visible means logged 由构造保证
 *     （本层不引入任何未落链的模型可见输入：新增可见输入必须新增事件类型，§3.5.5 红线；
 *     system prompt 组装属 M4/M2 职责，v1 不在本层旁路）；
 *  3. 凭据解析在适配器内（resolve→reveal，A080001 在首块前抛出 → runTurn catch → turn error，
 *     用户文案引导 car doctor）；
 *  4. 流式消费：delta 过 StreamRedactor（跨 chunk 命中不泄漏）+ toolCallDelta 聚合
 *     （半截 JSON 不解析——ADR-001 同纪律，length 时只交 truncatedTools）；
 *  5. assistant 文本事件落 M7（脱敏后 + secretsRedacted 计数留痕 meta）；
 *  6. finishReason 不可变透传为 ModelStep.stopReason（error/aborted → 'error'，BD-04 收口
 *     由 runTurn 落 turnEnd）；工具调用事件由 runTurn executeBatch 落（本层不重复）；
 *  7. 1.11-S2（D-33 / 计量设计 §3.3）：流尾 usage chunk → 'runtime'/'usage' 请求级事实落链
 *     （缺失 = provider 未回/流中断/畸形，禁补造；actor='runtime'、model_visible=0 不进模型
 *     消息流）——turn 级聚合在 stop.ts 收口单点，本层不做跨请求状态。
 */
import type { SessionLog } from '../session/log.ts'
import { TurnAborted, type ModelStep, type ToolCall } from '../loop/stop.ts'
import type { RuntimeCore } from './llm.ts'
import type { LlmUsage, ToolDefinition } from './types.ts'
import { StreamRedactor } from './redaction.ts'
import { scanSecrets } from '../security/secrets.ts'
import { CarM8Error, providerUnreachable, requestTimeout } from './errors.ts'

export interface ChatStepOptions {
  core: RuntimeCore
  log: SessionLog
  turnId: string
  /** 模型名（provider 侧路由） */
  model: string
  /** 工具声明面（ToolDefinition 含 declaredSideEffect；不出站权限面仅 schema） */
  tools: ToolDefinition[]
  maxTokens?: number
  adapterId?: string
  /** 1.4-S4（D-19）：turn 取消信号——chunk 间隙与流结束后（finish 检查前）检查，命中抛 TurnAborted */
  signal?: { aborted: boolean }
  /**
   * 1.14.1（K-MP-1 消费面 / D-39）：思考参数透传——chatStep 是宿主 model 回调的唯一路径，
   * 本形参补齐后 reasoning 才经 chatStep 可达（off / 缺席 = 不下发该字段，字节面零痕迹）；
   * 模型元数据思考档位判断在宿主侧（models:meta），内核防线 = 未知档位 fail-visible。
   */
  reasoning?: { effort: 'off' | 'low' | 'medium' | 'high' }
  /**
   * 1.19.0（D-S2-1 渲染提示面）：流式增量回调——宿主实时上屏数据源（发送后不空等的
   * 流式交互）。语义红线：
   *  - textDelta = StreamRedactor.push 的已遮蔽放行（跨 chunk 遮蔽驻留期 UI 略滞后——
   *    粒度换正确性），流尾 flush 残段同样回调；全部 textDelta 之和 + flush 尾巴
   *    ≡ 落链 assistant 全文（收敛一致，屏幕无第二事实源）；
   *  - toolName = 工具名首次可知时机（args 仍在流式聚合——半截 JSON 不解析，ADR-001
   *    同纪律）；同请求同名只回调一次；
   *  - 纯渲染提示：不落链、不持久、不影响 ModelStep 与 N1（事实本体仍以落盘行为准，
   *    assistant 事件到达前 UI 呈现的增量属临时态）；缺省（undefined）= 零行为变化。
   *  1.22（D-C1/D-C2）：+thinkingDelta = 思考流式上屏数据源（桌面批消费）——掩蔽流
   *    （独立 StreamRedactor 实例，与 assistant 文本同脱敏纪律；链侧 thinking 禁改写不变，
   *    审计面原文唯一事实源 = 链）；渲染提示级（同 toolName，无对拍红线——1.19 红线面
   *    不被 thinking 破坏，D-T6 延续）；内核 spec 内断言：thinkingDelta 之和 + flush
   *    ≡ 掩蔽(thinking 事件 payload 之和)。
   */
  onDelta?: (d: { textDelta?: string; toolName?: string; thinkingDelta?: string }) => void
}

/** ModelStep 加法扩展：脱敏计数留痕（S15 secretsRedacted 同名口径） */
export type ChatStepResult = ModelStep & { secretsRedacted: number }

export async function chatStep(opts: ChatStepOptions): Promise<ChatStepResult> {
  const { core, log, turnId, model, tools, maxTokens, adapterId } = opts

  // 1. 请求前断言（SQ-07 #2）：N1 失守 = 带病请求，显式拒绝
  const asserted = log.assertModelVisibleLogged()
  if (!asserted.ok) {
    throw new Error(`CAR-E-N1: 模型请求前快照与日志投影失配 @ atSeq=${asserted.failedAt}（Model-visible means logged 违规）`)
  }

  // 2. 请求消息 = 投影（角色系统：user/assistant/toolResult 与 LlmRequest 对齐）；
  //    toolCall 事件投影形态为 { role:'assistant', toolCall }（log.ts 口径）——此处归一化为
  //    content {toolCall} 载荷（适配器历史回路映射的唯一消费源）。
  //    1.5-BUG-1：此前仅透传 m.content，toolCall 属性被丢弃——工具调用历史在后续请求
  //    静默消失（真实 provider 对无 tool_calls 前驱的 tool 消息直接 400）；anthropic E2E
  //    生产调用点核查（1.5-GO-5）暴露，openai-compat 同样受益。
  //    1.15-S2（K-STEER-1 / D-47）：投影带活跃 turn 口径——turn 进行中落链的他 turn user
  //    事件（引导排队）不进当前 turn 请求（引导 ≠ 注入当前 turn 上下文红线）；无引导事件
  //    时与 1.14.1 投影逐字节一致（兼容线）。
  const messages = log.deriveMessages(undefined, { activeTurnId: turnId }).map(m => ({
    role: m.role as 'system' | 'user' | 'assistant' | 'toolResult',
    content: (m as unknown as { toolCall?: unknown }).toolCall !== undefined
      ? {
          toolCall: (m as unknown as { toolCall: unknown }).toolCall,
          // 1.21（R-TOKENHUB-1 / D-T3/D-T4）：投影层附加的同 turn thinking 三元组随 toolCall
          // 载荷透传（适配器回传消费——toAnthropic 前置 thinking 块；openai 形忽略该键）
          ...((m as unknown as { thinking?: unknown }).thinking !== undefined
            ? { thinking: (m as unknown as { thinking: unknown }).thinking }
            : {}),
        }
      : m.content,
  }))

  // 1.27.3（D-A2c）：deepseek 系纯壳占位——v4-flash 自适应思考（部分轮无 reasoning 输出，
  // usage output=42 实证）但 enforce 网关不分轮（T1-T5 间歇性 400：每 turn 首条 thinking 之前
  // 的 toolCall 消息 wire 上无 reasoning_content → HTTP 400 同文）。投影注入语义真实的显式
  // 声明（非伪造 provider 内容——模型确实无思考，占位文本是「缺席显式化」；社区实证网关校验
  // 只查 reasoning 在场性，null/空串仍 400 而非空占位可过）。**按模型族收口**：deepseek 系
  // 才注入——其他 anthropic/openai 网关（尤其 Claude 官方对无签名 thinking 块敏感）保持
  // 1.20 wire 字节不变（D-T5 兼容线，S33 golden 原样）。
  // 1.27.5 校正（D-A2d / S90）：上文「shell 消息违规」的归因与链上事实不符——纯壳单调用轮（含裸
  // 消息）续轮实测 200；T1-T5 的 400 全部发生在带 thinking 的并行响应之后，成因是一次响应被拆成
  // 多条 assistant 消息重放（已由 deriveMessages 响应组归并修复）。占位机制保留：对真实纯壳响应
  // 仍给出在场性保障，不改变已修复链路的 wire。
  if (/deepseek/i.test(model)) {
    for (const m of messages) {
      const c = m.content as { toolCall?: unknown; thinking?: unknown } | unknown
      if (m.role === 'assistant' && c != null && typeof c === 'object' && 'toolCall' in (c as object) && (c as { thinking?: unknown }).thinking === undefined) {
        ;(c as { thinking?: unknown }).thinking = { text: '（此轮模型未输出思考内容，直接发起工具调用）' }
      }
    }
  }

  // 4. 流式消费（3. 凭据解析在适配器首块前，A080001 由此传播）
  const redactor = new StreamRedactor()
  let text = ''
  const calls = new Map<number, { id?: string; name?: string; argsBuf: string }>()
  // 1.21（R-TOKENHUB-1 / D-T1/D-T2）→ 1.22（D-B1 多块硬化）：thinking 捕获累积——禁改写
  // （回传签名完整性 > 脱敏改写），provider 事实字节保真。单累加器升级为块数组：
  // thinkingBlockStart 且累积非空 = 封板前块（签名随块独立，不再跨块拼接）；redacted =
  // 封板 + 独立块（原「后块覆盖前块」缺陷消除）。单块流形态与 1.21.1 逐字节等价。
  type ThinkingBlock = { text: string; signature?: string; redacted?: boolean }
  const thinkingBlocks: ThinkingBlock[] = []
  let thCurText = ''
  let thCurSig = ''
  const sealThinkingBlock = () => {
    if (thCurText.length) thinkingBlocks.push({ text: thCurText, ...(thCurSig ? { signature: thCurSig } : {}) })
    thCurText = ''
    thCurSig = ''
  }
  // 1.22（D-C1）：思考掩蔽流——独立 StreamRedactor 实例（与 assistant 文本同脱敏纪律；
  // 链侧禁改写不变，UI 显示面与审计原文面分离）
  const thinkingRedactor = new StreamRedactor()
  let stopReason: ModelStep['stopReason'] | undefined
  let errorDetail: string | undefined
  // 1.23-W1（D-W1-2）：error chunk 细类捕获（最后一条 error chunk 的 kind——providerUnreachable
  // 携带 → runTurn turnEnd meta.kind；缺失 = 1.22 形态）
  let errorKind: string | undefined
  // 1.23-W1（D-W1-6）：零 chunk 甄别——流结束检查抛 TurnAborted 时区分「请求未发出（attempt 前
  // 静默收口）」与「在途打断」；chunk 间隙路径恒 in-flight
  let sawChunk = false
  let usage: LlmUsage | undefined

  const stream = core.chat({
    model,
    messages,
    tools,
    ...(maxTokens != null ? { maxTokens } : {}),
    ...(adapterId ? { adapterId } : {}),
    // 1.14.1（K-MP-1 消费面）：reasoning 透传（off/缺席 = 不下发）
    ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.log.sessionId ? { metadata: { sessionId: opts.log.sessionId, turnId, traceId: `${opts.log.sessionId}:${turnId}` } } : {}),
  })
  for await (const chunk of stream) {
    sawChunk = true
    // 1.4-S4（D-19）：chunk 间隙取消——此刻 assistant 尚未落链（流完才 append），无半截消息；
    // 1.23-W1（D-W1-6）：在途打断标注 in-flight
    if (opts.signal?.aborted) throw new TurnAborted('in-flight')
    if (chunk.delta !== undefined) {
      const masked = redactor.push(chunk.delta)
      text += masked
      if (masked && opts.onDelta) opts.onDelta({ textDelta: masked })
    }
    if (chunk.toolCallDelta) {
      const idx = chunk.toolCallDelta.index ?? 0
      const cur = calls.get(idx) ?? { argsBuf: '' }
      if (chunk.toolCallDelta.id) cur.id = chunk.toolCallDelta.id
      if (chunk.toolCallDelta.name) {
        cur.name = chunk.toolCallDelta.name
        // 1.19.0：工具名首次可知即回调（args 半截 JSON 不解析——ADR-001）；同名一次
        if (opts.onDelta) opts.onDelta({ toolName: cur.name })
      }
      if (chunk.toolCallDelta.argumentsDelta) cur.argsBuf += chunk.toolCallDelta.argumentsDelta
      calls.set(idx, cur)
    }
    // 1.21（D-T1）→ 1.22（D-B1 多块）：thinking 三面捕获——块数组累积（签名随块独立）+
    // 掩蔽流回调（D-C1：独立 redactor，masked 非空才回调）
    if (chunk.thinkingBlockStart !== undefined) sealThinkingBlock()
    if (chunk.thinkingDelta !== undefined) {
      thCurText += chunk.thinkingDelta
      if (opts.onDelta) {
        const masked = thinkingRedactor.push(chunk.thinkingDelta)
        if (masked) opts.onDelta({ thinkingDelta: masked })
      }
    }
    if (chunk.thinkingSignatureDelta !== undefined) thCurSig += chunk.thinkingSignatureDelta
    if (chunk.thinkingRedacted !== undefined) {
      sealThinkingBlock() // redacted = 独立块（不与前文本块拼接）
      thinkingBlocks.push({ text: chunk.thinkingRedacted, redacted: true })
      if (opts.onDelta) {
        const masked = thinkingRedactor.push(chunk.thinkingRedacted)
        if (masked) opts.onDelta({ thinkingDelta: masked })
      }
    }
    if (chunk.error) {
      errorDetail = chunk.error.message
      errorKind = chunk.error.kind // 1.23-W1（D-W1-2）：细类透传（最后一条 error chunk 为准）
    }
    if (chunk.usage) usage = chunk.usage // D-33：附着于最后一个 chunk——后到覆盖
    if (chunk.finishReason !== undefined) stopReason = chunk.finishReason === 'aborted' ? 'error' : chunk.finishReason
  }
  // 1.4-S4（D-19）：finish 检查前先查取消（适配器取消路径静默收口无 finishReason——
  // 必须先于此处的契约兜底，否则取消被误判为适配器违规）；
  // 1.23-W1（D-W1-6）：abortedAt 甄别——有 chunk = 在途打断（in-flight）；
  // 零 chunk = attempt 前静默收口，请求未发出（before-request）
  if (opts.signal?.aborted) throw new TurnAborted(sawChunk ? 'in-flight' : 'before-request')
  if (stopReason === undefined) {
    // 适配器层已保证首 finishReason（AL-05）；防御性兜底显式化
    throw new Error('CAR-E-LLM-FINISH: 流结束无 finishReason（适配器契约违规）')
  }
  // 1.19.0：flush 残段先回调后并入 text——textDelta 之和 + 尾巴 ≡ 落链 assistant 全文
  const tail = redactor.flush()
  if (tail && opts.onDelta) opts.onDelta({ textDelta: tail })
  text += tail
  // 1.22（D-B1/D-C1）：流尾封板末块 + 思考掩蔽流 flush 残段（渲染提示面，先于 finish 兜底——flush 不抛错）
  sealThinkingBlock()
  {
    const thTail = thinkingRedactor.flush()
    if (thTail && opts.onDelta) opts.onDelta({ thinkingDelta: thTail })
  }

  // 1.11-S2（D-33 / 计量设计 §3.3）：请求级 usage 事实落链（拿到 usage 的最后一个 chunk 即请求
  // 收尾；撞限/异常 turn 照常落——截断前已完成请求的 usage 事实不吞）。缺失 = provider 未回，
  // 禁补造；actor='runtime'、不进模型消息流（deriveMessages 不投影 usage，§2.5 红线）
  if (usage) {
    log.append('runtime', 'usage', turnId, {
      model: usage.model,
      adapterId: usage.adapterId,
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheCreation: usage.cacheCreationTokens,
      // 1.14-S3（K-MP-2b / D-41）：分段事实随事件落链——无分段 = 不带键（禁估算）
      ...(usage.segments ? { segments: usage.segments } : {}),
      providerRaw: usage.providerRaw,
    })
  }

  // 5a. 1.21（R-TOKENHUB-1 / D-T2）→ 1.22（D-B1）：thinking 事件落链——一块一事件（append-only
  //     最窄面，审计/投影按序聚合自然成立）。actor='model'，先于 assistant/toolCall（投影层按同
  //     turn 首 toolCall 附加回传）。payload = 块原文禁改写（签名完整性 > 脱敏改写——改写即回传
  //     校验失败）；secretsRedacted 仅计数留痕（审计信号，不复写）；redacted 形态 payload = data
  //     全文（meta.redacted=true）。**单块链（含 redacted 单块）meta 无 blockIndex = 与 1.21.1
  //     逐字节同形（D-B1 兼容线）；多块链每块带 blockIndex（0 起块序）**。无 thinking 块 = 零新
  //     事件（D-T5 字节兼容，链形态与 1.20 全等）。
  if (thinkingBlocks.length === 1) {
    const b = thinkingBlocks[0]!
    const secretsInThinking = scanSecrets(b.text).hits.length
    log.append('model', 'thinking', turnId, b.text, {
      ...(b.redacted ? { redacted: true } : {}),
      ...(b.signature ? { signature: b.signature } : {}),
      ...(secretsInThinking ? { secretsRedacted: secretsInThinking } : {}),
    })
  } else if (thinkingBlocks.length > 1) {
    thinkingBlocks.forEach((b, i) => {
      const secretsInThinking = scanSecrets(b.text).hits.length
      log.append('model', 'thinking', turnId, b.text, {
        ...(b.redacted ? { redacted: true } : {}),
        ...(b.signature ? { signature: b.signature } : {}),
        ...(secretsInThinking ? { secretsRedacted: secretsInThinking } : {}),
        blockIndex: i,
      })
    })
  }

  // 5. assistant 文本落 M7（脱敏后 + 计数留痕；空文本不产事件）
  //    flush 后兜底复扫只计数不复写：流式遮蔽已生效，>0 即流式边界逃逸的审计信号
  let secretsRedacted = 0
  if (text.length) {
    secretsRedacted = scanSecrets(text).hits.length
    log.append('model', 'assistant', turnId, text, { secretsRedacted })
  }

  // 6. finishReason → ModelStep（不可变透传；length 不解析 args——ADR-001 解析前收口）
  // 1.27.4（S-08）：自动兜底 id 纳入回合与请求代次——旧形态只含请求内 index 与工具名
  // （`tc-<idx>-<name>`），不同回合 / 同回合多次请求间必然重号（复核 S-08：按全局 id 配对时
  // 后一代结果吞前一代、恢复层漏补记）。链长在请求间严格递增 → 兜底 id 全链唯一；provider
  // 自带 id 的调用不受影响（跨 provider 重号由调用代次配对器兜住）。
  const fallbackGen = `${turnId}-${log.events.length}`
  if (stopReason === 'length') {
    // 与 toolUse 分支同按 provider index 生成兜底 id：同一响应可能有两个同名、无 id 的
    // 截断调用；漏掉 idx 会让它们在 maxTokensRetryReadOnly 补错重试时重号，配对器无法再分代。
    const truncated = [...calls.entries()].sort((a, b) => a[0] - b[0]).filter(([, c]) => c.id || c.name).map(([idx, c]) => ({ id: c.id ?? `tc-${fallbackGen}-${idx}-${c.name ?? 'unknown'}`, tool: c.name ?? 'unknown' }))
    return { stopReason: 'length', ...(text ? { text } : {}), truncatedTools: truncated, secretsRedacted }
  }
  if (stopReason === 'toolUse') {
    const toolCalls: ToolCall[] = []
    for (const [idx, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!c.name) continue
      let args: Record<string, unknown>
      try { args = c.argsBuf ? JSON.parse(c.argsBuf) as Record<string, unknown> : {} } catch {
        // toolUse 声明下 args 非法 JSON = 协议违规显式化（非 length 场景无 truncatedTools 口径）；
        // 1.23-W1（D-W1-3）：转 CarM8Error——turnEnd meta 获得 code/userHint/retryable + kind
        // 'proto-invalid-args'（detail 形态变更登记：CarM8Error 统一格式带（B080001）码后缀）
        throw new CarM8Error(
          'B080001',
          'CAR-E-LLM-PROTO',
          `工具调用 ${c.name} 参数非法 JSON（finishReason=${stopReason}，${errorDetail ?? '无附加错误'}）`,
          undefined,
          false,
          'proto-invalid-args',
        )
      }
      toolCalls.push({ id: c.id ?? `tc-${fallbackGen}-${idx}-${c.name}`, tool: c.name, args })
    }
    return { stopReason: 'toolUse', ...(text ? { text } : {}), ...(toolCalls.length ? { toolCalls } : {}), secretsRedacted }
  }
  // error（含 aborted 映射）：以 B080001 抛出 → runTurn catch → turnEnd error 携带 detail（BD-04 收口）；
  // 1.23-W1（D-W1-2）：细类 kind 透传（error chunk 捕获的 errorKind；缺失 = 1.22 形态）
  if (stopReason === 'error') {
    // 1.27.8（请求时限面）：本地时限中止（到点 / 停顿）单列错误面——上游可达，不是「不可达/重试耗尽」
    if (errorKind === 'deadline-exceeded' || errorKind === 'stream-stalled') {
      throw requestTimeout(errorDetail ?? 'provider 流被本地计时器中止', errorKind)
    }
    throw providerUnreachable(errorDetail ?? 'provider 返回 error 终止（无附加说明）', errorKind)
  }
  return { stopReason: 'stop', ...(text ? { text } : {}), secretsRedacted }
}
