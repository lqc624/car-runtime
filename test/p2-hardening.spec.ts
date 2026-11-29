/**
 * 安全复核 2026-11-29 · P2 批内核面回归（M-1 / M-2 / M-3 / M-11 / M-12）
 *
 * 判据：
 *  - M-1：非 Linux 探测 reason 如实（「无沙箱」字样——doctor 呈现不再有「有沙箱」假象）；
 *  - M-2：argv[0] 显式 PATH 解析（PATH 命中绝对化 / 含路径分隔符原样 / 未命中原样）；
 *    输出超限 = truncated + 树杀（code 非零 + ok false）；
 *  - M-3：Worker 构造同步抛错路径不占并发槽（静态门——'worker-spawn-failed' 回收点在位）；
 *  - M-11：StreamRedactor pending 超限局部 flush（锚点词驻留场景 pending 有界）；
 *    跨 chunk 真密钥仍遮蔽（正确性不回退）；
 *  - M-12：无引号 kv 形态命中（DB_PASSWORD=…）；低熵值不误伤；<16 字符 token 全遮蔽。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { probeCapabilities, SandboxExecutor, resolveExecutablePath } from '../src/sandbox/sandbox.ts'
import { StreamRedactor } from '../src/runtime-core/redaction.ts'
import { scanSecrets, redactSecrets } from '../src/security/secrets.ts'

test('M-1：非 Linux 探测 reason 如实（macOS = 无沙箱，不再有「原语未实装」的模糊表述）', async () => {
  const p = await probeCapabilities({ platform: 'darwin' })
  assert.equal(p.degraded, true)
  assert.match(p.reason ?? '', /无沙箱/)
  assert.match(p.reason ?? '', /Q-04/, 'confirm 约束仍在的说明保留')
})

test('M-2 resolveExecutablePath：PATH 命中绝对化 / 显式路径原样 / 未命中原样', () => {
  const node = resolveExecutablePath(process.platform === 'win32' ? 'node' : 'node')
  assert.ok(/[/\\]/.test(node), `PATH 命中应绝对化（得：${node}）`)
  assert.match(node.toLowerCase(), /node/)
  const abs = process.platform === 'win32' ? 'C:\\Windows\\system32\\cmd.exe' : '/bin/sh'
  assert.equal(resolveExecutablePath(abs), abs, '显式路径不解析')
  const missing = 'definitely-missing-cmd-xyz-12345'
  assert.equal(resolveExecutablePath(missing), missing, '未命中 = 原样（spawn ENOENT fail-visible）')
})

test('M-2 沙箱输出上限：9MB 输出 → truncated + 树杀（code 非零 ok false）', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'car-p2-sandbox-'))
  const probe = await probeCapabilities()
  const exec = new SandboxExecutor({ probe, audit: () => {}, workspace: ud })
  const r = await exec.exec({
    argv: [process.execPath, '-e', 'console.log("x".repeat(9 * 1024 * 1024))'],
    capabilities: [],
    mode: 'read-only',
    permissionMode: 'full',
  })
  assert.equal(r.truncated, true, '超限 truncation 标注')
  assert.equal(r.ok, false, '树杀后 code 非零 = ok false')
  assert.ok(r.stdout.length <= 9 * 1024 * 1024, '累积面封顶')
})

test('M-3 静态门：runCode.ts Worker 构造同步抛错路径回收并发槽（worker-spawn-failed 回收点在位）', () => {
  const src = readFileSync(join(fileURLToPath(import.meta.url), '..', '..', 'src', 'ptc', 'runCode.ts'), 'utf8')
  assert.match(src, /worker-spawn-failed/, '构造失败路径缺回收（M-3 槽位泄漏面回归）')
  assert.match(src, /active = Math\.max\(0, active - 1\)/, '构造失败须回收 active 槽')
})

test('M-11 StreamRedactor：锚点词驻留场景 pending 有界（超限局部 flush）', () => {
  const red = new StreamRedactor()
  // password 常见词驻留但永不补齐成命中——原形态 pending 无界增长
  for (let i = 0; i < 200; i++) red.push(`line ${i} password hint more text here padding-padding-padding\n`)
  assert.ok(red.pendingLength < 128 * 1024, `pending 有界（实际 ${red.pendingLength}）`)
  const tail = red.flush()
  assert.ok(tail.length < 128 * 1024, 'flush 收口有界')
})

test('M-11 StreamRedactor：跨 chunk 真密钥仍遮蔽（正确性不回退）', () => {
  const red = new StreamRedactor()
  let out = ''
  out += red.push('curl -H "sk-')
  out += red.push('abcdefghijklmnopqrst1234" https://api')
  out += red.flush()
  assert.ok(!out.includes('sk-abcdefghijklmnopqrst1234'), '跨 chunk 密钥全链遮蔽')
})

test('M-12 无引号 kv：DB_PASSWORD=… 命中；真低熵值不误伤；URL 值不误伤', () => {
  const hit = scanSecrets('DB_PASSWORD=Abcdef123456ghijkl\n')
  assert.ok(hit.hits.some((h) => h.name === 'kv-secret-unquoted'), '无引号 kv 命中')
  const low = scanSecrets('DB_PASSWORD=aaaaaaaaaaaaaaaa\n')
  assert.ok(!low.hits.some((h) => h.name === 'kv-secret-unquoted'), '低熵占位值不命中（L2 熵过滤）')
  const url = scanSecrets('API_ENDPOINT=https://api.example.com/v1/very/long/path\n')
  assert.ok(!url.hits.some((h) => h.name === 'kv-secret-unquoted'), 'URL 值不误伤')
  const masked = redactSecrets('DB_PASSWORD=Abcdef123456ghijkl\n')
  assert.ok(!masked.text.includes('Abcdef123456ghijkl'), '脱敏后原文不出')
})

test('M-12 maskToken 短值全遮蔽：<16 字符不保留首尾（原 9~15 暴露 8 字符面收口）', () => {
  // password kv 引号规则——12 位高熵短值（≥12 distinct 过 L2 熵阈 3.5，<16 触发全遮）
  // 靶料拆拼接（仓库级密钥扫描 fail-closed——j01 门禁；值本体在第二段拼接位）
  const r = redactSecrets('password = "' + 'Zq8#Lt2v!mK3' + '"\n')
  assert.ok(r.redacted > 0, '命中（12 位高熵过熵阈）')
  assert.ok(!r.text.includes('Lt2v'), '短值首尾不保留（全遮）')
  assert.ok(!r.text.includes('#Lt2v'), '值主体不保留')
})
