/**
 * M8 · 错误面（《系统设计》§3.5.1 六位错误码 + 代码库 CAR-E-* 前缀双轨）
 *
 *  - A080001 凭据缺失：不重试，用户文案引导 car doctor（SQ-07 凭据缺失分支）；
 *  - B080001 LLM Provider 不可达/重试耗尽：退避后重试（§3.5.4 基线——2 次指数退避 1s/2s）；
 *  - 两条均为「错误路径不改写 finishReason 语义」的守门错误：流中途失败以
 *    finishReason='error' chunk 收口（BD-04），首块前失败以 CarError 抛出（runTurn catch → turn error）。
 */

export type M8ErrorCode = 'A080001' | 'B080001'

export class CarM8Error extends Error {
  constructor(
    /** 六位错误码（§3.5.1 注册表） */
    readonly code: M8ErrorCode,
    /** CAR-E-* 代码库前缀（与 CAR-E-DEPCYCLE 等同风格） */
    readonly slug: string,
    message: string,
    /** 用户文案（§3.5.1 注册表原文） */
    readonly userHint?: string,
    /** 重试建议（A080001 不重试 / B080001 退避后重试） */
    readonly retryable = false,
    /**
     * 1.23-W1（D-W1-3）：失败细类（LlmErrorKind 注册表）——B080001 一码多形态的分型标注，
     * 经 runTurn closeTurn 落 turnEnd meta.kind（加法尾键，消费面免字符串反解）。
     * 缺省缺席 = 1.22 形态（A080001 凭据缺失以独立码区分，无需 kind）。
     */
    readonly kind?: string,
  ) {
    super(`${slug}: ${message}（${code}）`)
    this.name = 'CarM8Error'
  }
}

export function credentialMissing(provider: string, searched: string[]): CarM8Error {
  return new CarM8Error(
    'A080001',
    'CAR-E-CRED-MISSING',
    `未找到模型服务凭据（provider=${provider}，已检索：${searched.join('、') || '无可用通道'}）`,
    '未找到模型服务凭据，请运行 car doctor',
    false,
  )
}

export function providerUnreachable(detail: string, kind?: string): CarM8Error {
  return new CarM8Error(
    'B080001',
    'CAR-E-LLM-UNREACHABLE',
    `LLM Provider 不可达/重试耗尽：${detail}`,
    '模型服务暂时不可用，本轮已停止',
    true,
    kind,
  )
}

/**
 * 1.27.8（请求时限面）：本地时限中止——单请求整体时限到点 / 流停顿。与 providerUnreachable 分家：
 * 上游可达（还在出流 / 连接健在），是本地计时器切断了请求——文案不再报「不可达 / 重试耗尽」
 * （批 B 真模型演练实证误归：本地 120s 到点、上游 200 正常，屏上却显示「模型服务暂时不可用」）。
 * retryable：流停顿 = 可重试（网络抖动）；整体时限到点 = 不利原样重试（同参数必再撞线——放宽时限 /
 * 关思考 / 换模型才是处置）。code 仍属 B080001 六位码家族（码表不动），slug 单列。
 */
export function requestTimeout(detail: string, kind: 'deadline-exceeded' | 'stream-stalled'): CarM8Error {
  return new CarM8Error(
    'B080001',
    'CAR-E-LLM-TIMEOUT',
    `LLM 请求时限到点：${detail}`,
    kind === 'deadline-exceeded'
      ? '单个模型请求超出时限，本轮已停止——可调高时限、关闭思考或换模型'
      : '模型输出中途停顿（连续无数据），本轮已停止——可直接重试；反复出现请检查网络',
    kind === 'stream-stalled',
    kind,
  )
}
