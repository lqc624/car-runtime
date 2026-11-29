/**
 * H-4（安全复核 2026-11-29 P1）· 子进程环境白名单（内核内部件——stdio/sandbox/PTC worker 统一消费）
 *
 * 口径：
 *  - 模型驱动的子进程（MCP stdio server / SandboxExecutor / PTC worker）不再整继承
 *    process.env——复核 H-4 实锤：端点 Key 走 env 注入时 bash/MCP/沙箱/PTC 全继承面把
 *    「Key 不出进程边界」红线在 spawn 处打开（`echo %OPENAI_API_KEY%` 即外泄）；
 *  - 白名单 = 子进程启动所需的系统级键；白名单外一律不传（deny-by-default）；
 *  - 敏感键强制剥离（纵深双保险）：即便未来白名单误收，密钥类键名模式也不出进程边界；
 *  - MCP 显式 env（car.config mcp.servers.<n>.env / gateway env 入参）由调用方在白名单
 *    结果之上合并——用户显式声明的 server env 是配置面不是泄密面（resolveMcpHeaders 同域）；
 *  - 纯函数零 I/O（security/secrets.ts 同分层纪律）；桌面侧同名件独立实现（host-core/
 *    childEnv.ts——桌面禁深路径 import 内核内部件，双仓各自收口同一清单口径）。
 */

/** 子进程环境白名单（系统级启动所需；业务/机密键一律不传） */
export const CHILD_ENV_ALLOW: readonly string[] = [
  'PATH', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT',
  'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH',
  'LANG', 'LC_ALL', 'TZ', 'WINDIR', 'PROGRAMFILES', 'COMMONPROGRAMFILES',
]

/** 敏感键名剥离模式（纵深——白名单误收也不出边界） */
const SECRET_KEY_STRIP = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|AWS_|CAR_LLM_|CAR_ALLOW_ENV_CREDENTIALS|CAR_TRUST_ROOT)/i

export function buildChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const key of CHILD_ENV_ALLOW) {
    const v = env[key]
    if (v !== undefined) out[key] = v
  }
  // 纵深剥离：白名单键中若混入敏感命名（如自定义 PATH 注入形态）同样拦下
  for (const [key, v] of Object.entries(out)) {
    if (SECRET_KEY_STRIP.test(key)) delete out[key]
  }
  return out
}
