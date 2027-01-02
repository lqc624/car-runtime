/**
 * 1.4-S7 · MCP stdio 客户端传输（W1 MCP 工具进 turn）：spawn 子进程 + JSON-RPC 换行分隔 JSON
 *
 * 口径（1.4 规划 W1 MCP 块 / D-18）：
 *  - CAR → 外部 MCP Server 方向（gateway.ts ClientTransport 的真实通道实装——此前仅测试替身）；
 *    server 侧对偶（宿主 → CAR）见 src/host/stdio.ts；
 *  - 行协议：请求一行 JSON 写入 server stdin；响应按 id 匹配 pending 表（行解析容错跳过非 JSON 行）；
 *  - send 内建 30s 超时（fail-visible——gateway.register 的 tools/list 无外层 race，防挂死）；
 *  - stderr 不透传（server 诊断输出与协议通道隔离）；close = kill（car run 收口调用）；
 *  - H-4（安全复核 2026-11-29 P1）：spawn env = 白名单（buildChildEnv）——不再整继承
 *    process.env（端点 Key 等机密不出进程边界；显式 env 由调用方配置面另行合并）。
 *  - OR-A4（2027-01-02 修复类，九篇裁决 Q-OR-4 = A）：H-4 头注承诺的「显式 env 由调用方在白名单
 *    结果之上合并」此前从未兑现——config schema / CLI 帮助 / 网关明文门都已出货，但 spawn 只吃
 *    白名单，子进程静默拿不到声明 env（需要凭据的 stdio server 实际不可用）。本件补 StdioServerSpec.env
 *    可选字段（契约加法登记 seam.ts 头注，运行时符号零加法）+ resolveStdioEnv 单点：镜像 HTTP 侧
 *    resolveMcpHeaders——原始值先过明文凭据门（展开前）、`${NAME}` 任意位置展开、引用缺席显式报错
 *    （fail-visible，禁静默空值）；解析值只进 spawn env，永不落链 / 日志 / LLM 投影（调用方手里的
 *    spec.env 保持原始引用形态）。无 env 声明 → spawn env = buildChildEnv() 逐字节不变。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { buildChildEnv } from '../security/childEnv.ts'
import { containsPlaintextCredential, type ClientTransport, type JsonRpcResponse } from './gateway.ts'

export interface StdioServerSpec {
  command: string
  args?: string[]
  /** OR-A4：显式启动环境（原始 `${NAME}` 引用形态；明文拒绝 + 引用展开在 resolveStdioEnv 单点） */
  env?: Record<string, string>
}

/**
 * OR-A4 · 显式 env 合并（H-4 白名单基座之上；纯函数零 I/O）。无 raw → buildChildEnv() 本体（空态零漂移）。
 * 顺序铁律：先明文门后展开——`${REF}` 不命中模式、明文 sk- 直接拒（与 McpGateway.register 同守卫双保险）。
 */
function resolveStdioEnv(raw: Record<string, string> | undefined, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = buildChildEnv(env)
  if (!raw) return out
  const cred = containsPlaintextCredential(raw)
  if (cred) throw new Error(`CAR-E-MCP: ${cred}`)
  for (const [k, v] of Object.entries(raw)) {
    out[k] = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, name: string) => {
      const val = env[name]
      if (val === undefined || val === '') {
        throw new Error(`CAR-E-MCP: env.${k} 引用的环境变量 ${name} 未设置（fail-visible，禁静默空值）`)
      }
      return val
    })
  }
  return out
}

export function createStdioClientTransport(spec: StdioServerSpec): ClientTransport & { readonly alive: () => boolean } {
  // OR-A4：解析在 spawn 之前——坏声明（明文 / 引用缺席）同步抛出，不拉起一个注定不可用的子进程
  const childEnv = resolveStdioEnv(spec.env)
  const child: ChildProcess = spawn(spec.command, spec.args ?? [], { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv })
  const pending = new Map<number, (res: JsonRpcResponse) => void>()
  let buffer = ''
  let exited = false
  // L-3（安全复核 2026-11-29 低危）：行缓冲上限——server 失控输出无换行长流时原形态无界增长
  const MAX_LINE_BUFFER_BYTES = 1024 * 1024
  const failAllPending = (message: string): void => {
    for (const [id, settle] of pending) {
      settle({ jsonrpc: '2.0', id, error: { code: -32000, message } } as JsonRpcResponse)
    }
    pending.clear()
  }
  child.on('exit', () => {
    exited = true
    // L-3：子进程退出即 settle 全部在途 pending（原形态等 30s send 超时——挂死体验）
    failAllPending('CAR-E-MCP: stdio server exited（子进程退出——在途请求即时失败）')
  })
  child.stdout!.on('data', chunk => {
    buffer += chunk.toString('utf-8')
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      try {
        const res = JSON.parse(line) as JsonRpcResponse
        const settle = pending.get(res.id as number)
        if (settle) {
          pending.delete(res.id as number)
          settle(res)
        }
      } catch { /* 非 JSON 行容错跳过（server 诊断污染 stdin 协议通道时不断链） */ }
    }
    if (buffer.length > MAX_LINE_BUFFER_BYTES) {
      // 超帽：丢弃到最后换行为止（无换行 = 全弃）——fail-visible 留痕，禁静默吞
      console.error(`[mcp-stdio] line buffer over cap（${buffer.length} bytes）——丢弃至最后换行`)
      const lastNl = buffer.lastIndexOf('\n')
      buffer = lastNl >= 0 ? buffer.slice(lastNl + 1) : ''
    }
  })
  child.stderr!.on('data', () => { /* 隔离（见头注释） */ })
  child.on('error', () => {
    exited = true
    failAllPending('CAR-E-MCP: stdio server error（子进程错误——在途请求即时失败）')
  })

  const transport: ClientTransport & { readonly alive: () => boolean } = {
    send(req) {
      return new Promise((resolve, reject) => {
        if (!transport.alive()) {
          reject(new Error('CAR-E-MCP: stdio transport not alive（server 进程已退出）'))
          return
        }
        const timer = setTimeout(() => {
          pending.delete(req.id as number)
          reject(new Error('CAR-E-MCP: stdio send timeout (30s)'))
        }, 30_000)
        pending.set(req.id as number, res => {
          clearTimeout(timer)
          resolve(res)
        })
        try {
          child.stdin!.write(JSON.stringify(req) + '\n')
        } catch (e) {
          clearTimeout(timer)
          pending.delete(req.id as number)
          reject(e)
        }
      })
    },
    alive: () => !exited && child.exitCode === null && !child.killed,
    close: () => {
      try { child.kill() } catch { /* 已退出 */ }
    },
  }
  return transport
}
