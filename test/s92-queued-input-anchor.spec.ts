/**
 * s92 · 1.27.7（排队输入锚定派发点 / 2026-12-12 用户令「新发现的修复」）：排队回合首个请求的消息序。
 *
 * 缺陷（0.24.0 批 A 验收反转探针抓出；s91h 登记事实的修复面）：排队输入在**发出时刻**落链
 *（durability / 恢复面口径——不改），链上位置早于正在执行回合的回答；deriveMessages 按链序出消息 →
 * 排队回合的首个请求 = [上一问, 本问, 上一答]——自身输入排在上一回合回答之前、**末条是 assistant**；
 * 装配注入行（turnId='system'，派发后由 prepare 钩子落链）反倒排在本问之后，与普通回合
 *（注入行 → 输入）形态不一致。D-47 只隔离「更晚排队的输入」，不触及这一序。
 *
 * 规则（前缀的纯函数——N1 逐快照自洽由构造保持）：
 *  - 回合 T 名下**早于其 turn/dispatch 叙事**落链的 user 事件 = 派发前输入，投影到**锚位**：派发之后第一个
 *    装配阶段之外的事件之前——本回合的响应侧事件（assistant / toolCall / turnEnd…），或窗口期（首个响应
 *    落地前）落链的他回合输入；kind='system'（注入行 / 对象叙事）与 kind='compact' 不设锚，他回合的工具
 *    结果等也不设锚（输入不插进工具对中间）。前缀内尚无此类事件（= 首个请求时刻）→ 前缀末尾。锚位晚于
 *    装配注入行 → 排队回合的请求与「同一条消息串行发送」逐字节同形（末条 user）。
 *  - 派发之后落链的 user 事件（引导进运行中的回合）不锚定——链序即对话序。
 *  - 未派发的排队输入保持链上位置（仍由 D-47 隔离）；派发后才进入对话。
 *  - 压缩同口径：折叠边界按锚位判——作答在保护段的回合其输入也是活消息（排队输入不再被摘要吞掉——
 *    修复前边界按输入自身 seq 判，排队期间触发压缩的输入在执行时只剩摘要里的截断提及）；作答已折叠的
 *    回合，输入随作答留在摘要里。
 *  - 兼容线（精确判据）：链上无 turn/dispatch 叙事（0.23.0 前的历史链、非桌面宿主）→ 零锚定，投影与
 *    1.27.6 逐字节一致（s92j 钉死；全套件既有顺序断言 = 更广的兼容证据）。有叙事的链里，某回合的输入
 *    挪位 ⟺ 它的 user 事件与锚位之间夹着别的模型可见事件——排队回合必然（上一回合的回答在中间）；
 *    不排队的回合只在「派发后、首个响应前」恰好有注入行 / 他回合输入落链的窄窗口才挪位（纯重排）。
 *
 * 落码前红证（2026-12-12，修复面断言）：s91h（翻红改写）+ s92a / b / c / e / f / f″ / g / k / l；
 * s92d / f′ / h / i / j 为不破守卫（修复前后恒绿——钉的是「不该变的」：前缀纯函数 / 已折叠回合不复活 /
 * 派发后引导不锚定 / 未派发输入不挪位 / 无叙事链逐字节不变）。s92m / n 是首版落码后由 s92i 红（锚在
 * 「前缀末尾」时窗口期排队的输入会排到本回合输入之前）与工具对相邻性推演补写的边界用例——无落码前
 * 红证，以变异验证登记（锚定总开关关闭 / 锚位退化为「派发后首个任意事件」两处变异下必红）。
 * s92p / p′（随机链性质）同为首版落码后补写：p′ 的对话序不变量在锚定总开关关闭的变异下必红；p 钉的是
 * 前缀纯函数（修复前后恒成立），属守卫。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTurn } from '../src/loop/stop.ts'
import { SessionLog, type SessionEvent } from '../src/session/log.ts'
import { retractQueuedTurn } from '../src/session/retract.ts'
import { applyCompaction } from '../src/session/compact.ts'

type Msg = { role: string; content?: unknown; toolCall?: unknown }

/** 宿主调度叙事（桌面 runTurnAndClose 形态——runTurn 之前落链） */
const dispatch = (log: SessionLog, turnId: string): SessionEvent =>
  log.append('runtime', 'system', turnId, { type: 'turn/dispatch', turnId })
/** 装配注入行（桌面 prepareTurn 形态：kind='system' 字符串载荷、turnId='system'——不归属回合） */
const inj = (log: SessionLog, text: string): SessionEvent =>
  log.append('user', 'system', 'system', text, { injection: 'persona' })
const close = (log: SessionLog, turnId: string, reason = 'completed'): void => {
  log.append('runtime', 'system', turnId, { type: 'settlement', turnId, reason })
  log.append('runtime', 'turnEnd', turnId, null, { reason })
}
/** 普通回合（桌面 sendTurn 形态）：注入行 → user → dispatch → assistant → settlement → turnEnd */
const normalTurn = (log: SessionLog, turnId: string, text: string, answer: string): void => {
  inj(log, `装配:${turnId}`)
  log.append('user', 'user', turnId, text)
  dispatch(log, turnId)
  reply(log, turnId, answer)
}
/** 回合作答段（assistant → settlement → turnEnd） */
function reply(log: SessionLog, turnId: string, answer: string): void {
  log.append('model', 'assistant', turnId, answer)
  close(log, turnId)
}
/** runTurn 的桩模型：chatStep 的落链职责由桩承担（assistant 文本入链），单步 stop */
const say = (log: SessionLog, turnId: string, text: string) => async (): Promise<{ stopReason: 'stop'; text: string }> => {
  log.append('model', 'assistant', turnId, text)
  return { stopReason: 'stop', text }
}
/** [role, 正文]（toolCall 消息的载荷在 toolCall 键——chatStep 同样映射为 content） */
const shape = (msgs: Msg[]): unknown[] => msgs.map((m) => [m.role, m.toolCall !== undefined ? m.toolCall : m.content])
/** 回合视角的请求投影（chatStep 同口径：activeTurnId = 该回合） */
const req = (log: SessionLog, turnId: string, upTo?: number): Msg[] => log.deriveMessages(upTo, { activeTurnId: turnId })

test('s92a 排队回合首个请求 = 串行同形：上一回合回答在前、注入行其次、自身输入殿后（末条 user）', () => {
  const log = new SessionLog('s92a')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '问二') // T1 执行中排队 ×2（发出时刻落链——durability 口径不变）
  log.append('user', 'user', 'T3', '问三')
  reply(log, 'T1', '答一')
  dispatch(log, 'T2')
  inj(log, '装配:T2')
  const at = log.events.length // ← T2 首个请求时刻
  const t2First = req(log, 'T2')
  assert.deepEqual(
    shape(t2First),
    [['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'], ['system', '装配:T2'], ['user', '问二']],
    'T2 首个请求：对话序、末条 user；更晚排队的「问三」仍被 D-47 隔离',
  )
  reply(log, 'T2', '答二')
  dispatch(log, 'T3')
  inj(log, '装配:T3')
  assert.deepEqual(
    shape(req(log, 'T3')),
    [
      ['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'],
      ['system', '装配:T2'], ['user', '问二'], ['assistant', '答二'],
      ['system', '装配:T3'], ['user', '问三'],
    ],
    'T3 首个请求：全程对话序',
  )
  reply(log, 'T3', '答三')
  assert.deepEqual(shape(log.deriveMessages()), shape(req(log, 'T3')), '缺省口径（回放 / 导出）= 同一对话序')
  assert.equal(JSON.stringify(req(log, 'T2', at)), JSON.stringify(t2First), 'T2 首个请求的前缀投影不因其后落链的事件而变（N1 重算同形）')
})

test('s92b 同形不变量：排队发出的请求与「该消息串行发送」的请求逐字节相等（首步与续步）', () => {
  const queued = new SessionLog('s92b-q')
  inj(queued, '装配:T1')
  queued.append('user', 'user', 'T1', '问一')
  dispatch(queued, 'T1')
  queued.append('user', 'user', 'T2', '问二') // T1 执行中排队
  reply(queued, 'T1', '答一')
  dispatch(queued, 'T2')
  inj(queued, '装配:T2')

  const serial = new SessionLog('s92b-s')
  normalTurn(serial, 'T1', '问一', '答一')
  inj(serial, '装配:T2') // T1 收口之后才发出
  serial.append('user', 'user', 'T2', '问二')
  dispatch(serial, 'T2')

  assert.equal(JSON.stringify(req(queued, 'T2')), JSON.stringify(req(serial, 'T2')), '首步请求逐字节同形')
  reply(queued, 'T2', '答二')
  reply(serial, 'T2', '答二')
  assert.equal(JSON.stringify(req(queued, 'T2')), JSON.stringify(req(serial, 'T2')), '续步请求逐字节同形')
})

test('s92c D-47 不破：运行中回合的请求不含更晚排队的输入（任意前缀）；其后排队回合自身的请求仍是对话序', () => {
  const log = new SessionLog('s92c')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  const from = log.events.length
  log.append('user', 'user', 'T2', '问二')
  log.append('user', 'user', 'T3', '问三')
  reply(log, 'T1', '答一')
  for (let n = from; n <= log.events.length; n++) {
    const t1 = JSON.stringify(req(log, 'T1', n))
    assert.equal(t1.includes('问二'), false, `T1 请求（前缀 ${n}）不含「问二」`)
    assert.equal(t1.includes('问三'), false, `T1 请求（前缀 ${n}）不含「问三」`)
  }
  dispatch(log, 'T2')
  inj(log, '装配:T2')
  log.append('user', 'user', 'T4', '问四') // T2 执行期间用户又排一条
  assert.deepEqual(
    shape(req(log, 'T2')),
    [['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'], ['system', '装配:T2'], ['user', '问二']],
    'T2 请求不含更晚排队的「问四」',
  )
  reply(log, 'T2', '答二')
  dispatch(log, 'T3') // FIFO：T3 先于 T4 执行
  inj(log, '装配:T3')
  reply(log, 'T3', '答三')
  dispatch(log, 'T4')
  inj(log, '装配:T4')
  assert.deepEqual(
    shape(req(log, 'T4')),
    [
      ['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'],
      ['system', '装配:T2'], ['user', '问二'], ['assistant', '答二'],
      ['system', '装配:T3'], ['user', '问三'], ['assistant', '答三'],
      ['system', '装配:T4'], ['user', '问四'],
    ],
    'T4 首个请求：全程对话序',
  )
})

test('s92d 守卫·前缀纯函数：每个前缀长度的投影只依赖该前缀（两种口径）；快照事后重算逐字节一致', () => {
  const log = new SessionLog('s92d')
  normalTurn(log, 'T1', '问一', '答一')
  log.append('user', 'user', 'T2', '问二') // T1 执行中排队（脚本简化：紧随其后落链）
  dispatch(log, 'T2')
  log.append('user', 'user', 'T3', '问三') // T2 执行中排队
  inj(log, '装配:T2')
  log.snapshotModelRequest({ activeTurnId: 'T2' }) // T2 首个请求时刻的快照
  reply(log, 'T2', '答二')
  dispatch(log, 'T3')
  inj(log, '装配:T3')
  log.snapshotModelRequest({ activeTurnId: 'T3' })
  reply(log, 'T3', '答三')
  const filters: Array<string | undefined> = [undefined, 'T1', 'T2', 'T3']
  for (let n = 0; n <= log.events.length; n++) {
    const prefix = SessionLog.fromEvents('s92d-prefix', log.events.slice(0, n))
    for (const f of filters) {
      const opts = f ? { activeTurnId: f } : undefined
      assert.equal(JSON.stringify(log.deriveMessages(n, opts)), JSON.stringify(prefix.deriveMessages(undefined, opts)), `前缀 ${n} / 口径 ${f ?? '缺省'}：投影只依赖前缀`)
    }
  }
  assert.deepEqual(log.assertModelVisibleLogged(), { ok: true }, 'N1：链继续增长后，既有快照重算逐字节一致')
})

test('s92e runTurn 实链：排队回合的首个请求 = 串行同形（宿主 dispatch 叙事 + prepare 钩子注入），N1 全链自洽', async () => {
  const log = new SessionLog('s92e')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '问二') // T1 执行中排队
  await runTurn({ log, turnId: 'T1', model: say(log, 'T1', '答一'), tools: new Map() })
  const seen: Msg[][] = []
  dispatch(log, 'T2') // 桌面 pump 形态：先落 dispatch，再 runTurn（prepare 内装配）
  const result = await runTurn({
    log,
    turnId: 'T2',
    model: () => {
      seen.push(req(log, 'T2'))
      return say(log, 'T2', '答二')()
    },
    tools: new Map(),
    prepare: () => { inj(log, '装配:T2') },
  })
  assert.equal(result.reason, 'completed')
  assert.equal(seen.length, 1)
  assert.deepEqual(shape(seen[0]!), [['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'], ['system', '装配:T2'], ['user', '问二']], 'T2 的实际请求：对话序、末条 user')
  assert.equal(log.assertModelVisibleLogged().ok, true, 'N1：全部快照与日志前缀投影逐字节一致')
})

const LONG = '这一条排队输入很长，摘要只会留下截断的提及。'.repeat(12)

test('s92f 压缩同口径：折叠边界按锚位判——排队输入在派发后以活消息重现（不再被摘要吞掉）', () => {
  assert.ok(LONG.length > 200)
  const log = new SessionLog('s92f')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', LONG) // 排队输入（发出时刻落链）
  reply(log, 'T1', '答一')
  dispatch(log, 'T2')
  // 折叠边界 = 排队输入自身 seq 之后（[0, 4)：T1 的注入行 / 输入 / 派发 + 排队输入）——compact 事件本身在
  // 派发之后落链（排队回合 prepare 内触发压缩的链位），边界由 payload 声明
  log.append('runtime', 'compact', 'compaction', { summary: '[会话压缩摘要] …', compactedUpTo: 4 })
  inj(log, '装配:T2')
  assert.deepEqual(shape(req(log, 'T2')), [['system', '[会话压缩摘要] …'], ['assistant', '答一'], ['system', '装配:T2'], ['user', LONG]], 'T2 首个请求：摘要之后是自己的完整输入')
  reply(log, 'T2', '答二')
  assert.equal(req(log, 'T2').at(-2)?.content, LONG, '续步请求照带完整输入')
})

test('s92f′ 守卫·已整回合折叠的不复活：派发与作答都在边界之前的回合，其输入留在摘要里', () => {
  const log = new SessionLog('s92f-done')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '问二') // T1 执行中排队
  reply(log, 'T1', '答一')
  dispatch(log, 'T2')
  inj(log, '装配:T2')
  reply(log, 'T2', '答二') // T2 整回合（含派发前输入的锚位）都在折叠边界之前
  log.append('runtime', 'compact', 'compaction', { summary: '[会话压缩摘要] …', compactedUpTo: log.events.length })
  inj(log, '装配:T3')
  log.append('user', 'user', 'T3', '问三')
  dispatch(log, 'T3')
  assert.deepEqual(shape(req(log, 'T3')), [['system', '[会话压缩摘要] …'], ['system', '装配:T3'], ['user', '问三']], 'T3 首个请求 = 摘要 + 保护段，已折叠回合的输入不出摘要')
})

test('s92f″ 压缩同口径（真实 planCompaction）：T1 执行中排队五条、队首回合 prepare 内触发压缩——队首的完整输入仍是活消息', async () => {
  const log = new SessionLog('s92f-real')
  log.append('runtime', 'system', 'session', { type: 'session-start' })
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  await runTurn({
    log,
    turnId: 'T1',
    model: async () => {
      for (const t of ['Q1', 'Q2', 'Q3', 'Q4', 'Q5']) log.append('user', 'user', t, t === 'Q1' ? LONG : `正文:${t}`) // T1 执行中排队五条
      return say(log, 'T1', '答一')()
    },
    tools: new Map(),
  })
  const seen: Msg[][] = []
  dispatch(log, 'Q1')
  const result = await runTurn({
    log,
    turnId: 'Q1',
    model: () => {
      seen.push(req(log, 'Q1'))
      return say(log, 'Q1', '答Q1')()
    },
    tools: new Map(),
    prepare: () => {
      inj(log, '记忆:Q1')
      applyCompaction(log, { turnId: 'compaction' }) // 缺省保护最近 4 turn：Q2~Q5 的输入受保护，Q1 的输入落在折叠区间
      inj(log, '装配:Q1')
    },
  })
  assert.equal(result.reason, 'completed')
  const compact = log.events.find((e) => e.kind === 'compact')
  assert.ok(compact, '压缩已落链')
  const summary = String((compact!.payload as { summary: string }).summary)
  assert.ok(summary.includes('折叠'), '摘要由缺省确定性生成器产出')
  // 折叠 [1,5) = T1 的注入行 / 问一 / 派发 + Q1 的输入：T1 的作答（seq ≥ 5）在保护段，其输入随派发留在摘要里；
  // Q1 的输入虽在折叠区间，但它的作答在边界之后 → 活消息（修复前：Q1 执行时看不到自己的输入）
  assert.deepEqual(shape(seen[0]!), [['system', summary], ['assistant', '答一'], ['system', '记忆:Q1'], ['system', '装配:Q1'], ['user', LONG]], 'Q1 的实际请求：摘要 + T1 的作答 + 注入行 + 自己的完整输入（更晚排队的 Q2~Q5 被 D-47 隔离）')
  assert.equal(log.assertModelVisibleLogged().ok, true, 'N1')
})

test('s92g 与撤回正交：被撤回的排队输入不因锚定复活；其后回合的请求是对话序', () => {
  const log = new SessionLog('s92g')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '问二')
  log.append('user', 'user', 'T3', '问三')
  reply(log, 'T1', '答一')
  retractQueuedTurn(log, 'T2')
  dispatch(log, 'T3')
  inj(log, '装配:T3')
  assert.deepEqual(shape(req(log, 'T3')), [['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'], ['system', '装配:T3'], ['user', '问三']], '「问二」零残留，「问三」殿后')
  assert.equal(JSON.stringify(log.deriveMessages()).includes('问二'), false, '缺省口径同样零残留')
})

test('s92h 守卫·派发之后落链的 user 事件不锚定：引导进运行中的回合保持链序（工具环内）', () => {
  const log = new SessionLog('s92h')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('model', 'assistant', 'T1', '先查一下')
  log.append('model', 'toolCall', 'T1', { id: 'c1', tool: 'probe', args: {} })
  log.append('plugin', 'toolResult', 'T1', { id: 'c1', result: 'ok' })
  log.append('user', 'user', 'T1', '顺便看下 B') // 引导：归属运行中的 T1、派发之后落链
  assert.deepEqual(shape(req(log, 'T1')), [
    ['system', '装配:T1'],
    ['user', '问一'],
    ['assistant', '先查一下'],
    ['assistant', { id: 'c1', tool: 'probe', args: {} }],
    ['toolResult', { id: 'c1', result: 'ok' }],
    ['user', '顺便看下 B'],
  ], '链序即对话序：引导停在工具结果之后，不被挪到回合起点')
})

test('s92i 守卫·未派发的排队输入保持链上位置：缺省口径与 1.27.6 一致，运行中回合的请求由 D-47 隔离', () => {
  const log = new SessionLog('s92i')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '问二')
  log.append('user', 'user', 'T3', '问三')
  assert.deepEqual(shape(log.deriveMessages()), [['system', '装配:T1'], ['user', '问一'], ['user', '问二'], ['user', '问三']], '未派发 = 还没进入对话，不挪位')
  assert.deepEqual(shape(req(log, 'T1')), [['system', '装配:T1'], ['user', '问一']], '运行中回合的请求不见排队输入（D-47）')
})

test('s92j 守卫·兼容线：链上无 turn/dispatch 叙事 → 零锚定，投影与 1.27.6 逐字节一致', () => {
  const log = new SessionLog('s92j')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  log.append('user', 'user', 'T2', '问二') // 与 s92a 同一事件脚本，去掉全部 dispatch 叙事
  log.append('user', 'user', 'T3', '问三')
  reply(log, 'T1', '答一')
  inj(log, '装配:T2')
  assert.deepEqual(shape(req(log, 'T2')), [['system', '装配:T1'], ['user', '问一'], ['user', '问二'], ['assistant', '答一'], ['system', '装配:T2']], '链序形态（1.27.6 行为不变——旧链 / 非桌面宿主）')
  reply(log, 'T2', '答二')
  inj(log, '装配:T3')
  assert.deepEqual(shape(req(log, 'T3')), [['system', '装配:T1'], ['user', '问一'], ['user', '问二'], ['user', '问三'], ['assistant', '答一'], ['system', '装配:T2'], ['assistant', '答二'], ['system', '装配:T3']], '链序形态')
})

test('s92k 装配失败回合：输入在派发点进入对话——其后回合的请求里它与自己的注入行相邻，不再挤到更早回合的回答之前', async () => {
  const log = new SessionLog('s92k')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '问二') // T1 执行中排队
  await runTurn({ log, turnId: 'T1', model: say(log, 'T1', '答一'), tools: new Map() })
  dispatch(log, 'T2')
  let modelCalls = 0
  const failed = await runTurn({
    log,
    turnId: 'T2',
    model: () => {
      modelCalls++
      return say(log, 'T2', '不应被调用')()
    },
    tools: new Map(),
    prepare: () => {
      inj(log, '装配:T2')
      throw new Error('CAR-E-DESKTOP: 附件读取失败（fail-visible）')
    },
  })
  assert.equal(failed.reason, 'error', '装配失败 = 正常 error 收口（零模型调用）')
  assert.equal(modelCalls, 0)
  inj(log, '装配:T3')
  log.append('user', 'user', 'T3', '问三')
  dispatch(log, 'T3')
  assert.deepEqual(
    shape(req(log, 'T3')),
    [['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'], ['system', '装配:T2'], ['user', '问二'], ['system', '装配:T3'], ['user', '问三']],
    'T3 首个请求：「问二」紧跟自己的注入行（该回合无模型输出），「问三」殿后',
  )
  assert.equal(log.assertModelVisibleLogged().ok, true, 'N1')
})

test('s92m 窗口期排队：回合首个响应落地前用户又排一条——本回合输入仍在前（缺省口径），新输入照常被 D-47 隔离', () => {
  const log = new SessionLog('s92m')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '问二') // T1 首个请求尚在流式返回（前缀内还没有 T1 的响应事件）
  assert.deepEqual(shape(log.deriveMessages()), [['system', '装配:T1'], ['user', '问一'], ['user', '问二']], '缺省口径：T1 的输入先于窗口期排队的「问二」（不因「锚在前缀末尾」被排到后面）')
  assert.deepEqual(shape(req(log, 'T1')), [['system', '装配:T1'], ['user', '问一']], 'T1 的请求不见「问二」（D-47）')
  reply(log, 'T1', '答一')
  dispatch(log, 'T2')
  inj(log, '装配:T2')
  assert.deepEqual(shape(req(log, 'T2')), [['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'], ['system', '装配:T2'], ['user', '问二']], 'T2 首个请求仍与串行同形')
})

test('s92n 他回合的晚到工具结果不设锚：排队输入不插进工具对中间', () => {
  const log = new SessionLog('s92n')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('model', 'assistant', 'T1', '先查')
  log.append('model', 'toolCall', 'T1', { id: 'c9', tool: 'probe', args: {} })
  close(log, 'T1', 'aborted')
  log.append('user', 'user', 'T2', '问二')
  dispatch(log, 'T2')
  log.append('plugin', 'toolResult', 'T1', { id: 'c9', error: 'late' }) // T1 的晚到结果：派发 T2 之后才落链
  inj(log, '装配:T2')
  assert.deepEqual(
    shape(req(log, 'T2')),
    [['user', '问一'], ['assistant', '先查'], ['assistant', { id: 'c9', tool: 'probe', args: {} }], ['toolResult', { id: 'c9', error: 'late' }], ['system', '装配:T2'], ['user', '问二']],
    '输入落在工具对之后、注入行之后（工具对相邻性不破）',
  )
})

test('s92l 同回合多条派发前输入：按链序并列锚位（都在注入行之后、响应之前）', () => {
  const log = new SessionLog('s92l')
  inj(log, '装配:T1')
  log.append('user', 'user', 'T1', '问一')
  dispatch(log, 'T1')
  log.append('user', 'user', 'T2', '甲')
  log.append('user', 'user', 'T2', '乙') // 宿主守规形态是每条独立 turnId；同 turnId 多条为内核既有容忍形态
  reply(log, 'T1', '答一')
  dispatch(log, 'T2')
  inj(log, '装配:T2')
  assert.deepEqual(shape(req(log, 'T2')), [['system', '装配:T1'], ['user', '问一'], ['assistant', '答一'], ['system', '装配:T2'], ['user', '甲'], ['user', '乙']], '两条输入并列、链序不乱')
})

// ────────────── 随机链性质（固定种子——确定性）：N1 / 前缀纯函数 / 对话序 ──────────────

/** mulberry32——固定种子可复现 */
function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 桌面形态的随机链：普通回合（注入行 → user → dispatch）/ 排队（发出时刻落链）/ FIFO 派发（dispatch →
 * 注入行）/ 引导进运行中的回合 / 工具环 / 撤回 / 压缩（可选）/ 随机时刻的请求快照（随机活跃回合口径）。
 * 收尾把运行中的回合作答收口、剩余队列按 FIFO 执行——终态是稳定链。
 */
function genChain(seed: number, opts: { compaction: boolean }): { log: SessionLog; executed: string[]; retracted: string[] } {
  const rand = prng(seed)
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!
  const log = new SessionLog(`s92p-${seed}`)
  inj(log, '会话提示')
  let n = 0
  let running: string | null = null
  const queue: string[] = []
  const executed: string[] = []
  const retracted: string[] = []
  const start = (): void => {
    const id = `T${++n}`
    inj(log, `装配:${id}`)
    log.append('user', 'user', id, `问:${id}`)
    dispatch(log, id)
    running = id
    executed.push(id)
  }
  const finish = (): void => {
    log.append('model', 'assistant', running!, `答:${running}`)
    close(log, running!)
    running = null
  }
  const steps = 24 + Math.floor(rand() * 24)
  for (let i = 0; i < steps; i++) {
    const roll = rand()
    if (running === null && queue.length === 0) {
      if (roll < 0.2) inj(log, `注入:${i}`)
      else start()
    } else if (running === null) {
      if (roll < 0.5) {
        const id = queue.shift()!
        dispatch(log, id)
        if (rand() < 0.8) inj(log, `装配:${id}`)
        running = id
        executed.push(id)
      } else if (roll < 0.7) {
        const id = `T${++n}`
        log.append('user', 'user', id, `问:${id}`)
        queue.push(id)
      } else if (roll < 0.85 && queue.length > 0) {
        const k = Math.floor(rand() * queue.length)
        try {
          retractQueuedTurn(log, queue[k]!)
          retracted.push(queue[k]!)
          queue.splice(k, 1)
        } catch { /* 已折入摘要等 fail-visible 拒绝——跳过 */ }
      } else if (opts.compaction) {
        try { applyCompaction(log, { turnId: 'compaction', protectLastTurns: pick([1, 2, 4]) }) } catch { /* NORANGE 等 fail-visible——跳过 */ }
      } else inj(log, `注入:${i}`)
    } else if (roll < 0.28) {
      const id = `T${++n}`
      log.append('user', 'user', id, `问:${id}`)
      queue.push(id)
    } else if (roll < 0.38) log.append('user', 'user', running, `引导:${i}`)
    else if (roll < 0.5) {
      const calls = 1 + Math.floor(rand() * 2)
      for (let k = 0; k < calls; k++) {
        const cid = `c${i}-${k}`
        log.append('model', 'toolCall', running, { id: cid, tool: 'probe', args: { k } })
        if (rand() < 0.9) log.append('plugin', 'toolResult', running, { id: cid, result: 'ok' })
      }
    } else if (roll < 0.55) inj(log, `注入:${i}`)
    else finish()
    if (rand() < 0.15) log.snapshotModelRequest(running ? { activeTurnId: pick([running, ...queue]) } : {})
  }
  if (running) finish()
  while (queue.length > 0) {
    const id = queue.shift()!
    dispatch(log, id)
    inj(log, `装配:${id}`)
    log.append('model', 'assistant', id, `答:${id}`)
    close(log, id)
    executed.push(id)
  }
  return { log, executed, retracted }
}

test('s92p 随机链性质（固定种子）：N1 快照自洽 + 每个前缀 × 多口径的投影只依赖前缀（含压缩 / 撤回 / 引导 / 工具环）', () => {
  for (const compaction of [false, true]) {
    for (let seed = 1; seed <= 120; seed++) {
      const { log } = genChain(seed, { compaction })
      const turnIds = [...new Set(log.events.map((e) => e.turnId))].filter((t) => t.startsWith('T'))
      const filters: Array<string | undefined> = [undefined, ...turnIds.slice(0, 3)]
      for (let n = 0; n <= log.events.length; n++) {
        const prefix = SessionLog.fromEvents(`s92p-${seed}-${n}`, log.events.slice(0, n))
        for (const f of filters) {
          const o = f ? { activeTurnId: f } : undefined
          assert.equal(JSON.stringify(log.deriveMessages(n, o)), JSON.stringify(prefix.deriveMessages(undefined, o)), `seed=${seed} compaction=${compaction} 前缀=${n} 口径=${f ?? '缺省'}`)
        }
      }
      assert.deepEqual(log.assertModelVisibleLogged(), { ok: true }, `seed=${seed} compaction=${compaction}：N1`)
    }
  }
})

test('s92p′ 随机链性质（固定种子，无压缩）：终态投影 = 对话序——输入在自己的作答之前、前一回合作答之后；撤回输入零残留', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const { log, executed, retracted } = genChain(seed, { compaction: false })
    const texts = log.deriveMessages().map((m) => String(m.content))
    const at = (text: string): number => {
      const i = texts.indexOf(text)
      assert.ok(i >= 0, `seed=${seed}：缺消息 ${text}`)
      return i
    }
    for (const t of retracted) assert.equal(texts.includes(`问:${t}`), false, `seed=${seed}：已撤回输入 ${t} 不得出现`)
    for (let k = 0; k < executed.length; k++) {
      const t = executed[k]!
      assert.ok(at(`问:${t}`) < at(`答:${t}`), `seed=${seed}：${t} 的输入在其作答之前`)
      if (k > 0) assert.ok(at(`答:${executed[k - 1]!}`) < at(`问:${t}`), `seed=${seed}：${t} 的输入在上一执行回合的作答之后`)
    }
    for (const m of log.events.filter((e) => e.kind === 'user' && typeof e.payload === 'string' && e.payload.startsWith('引导:'))) {
      assert.ok(at(`问:${m.turnId}`) < at(String(m.payload)) && at(String(m.payload)) < at(`答:${m.turnId}`), `seed=${seed}：引导 ${m.payload} 停在 ${m.turnId} 的输入与作答之间`)
    }
  }
})
