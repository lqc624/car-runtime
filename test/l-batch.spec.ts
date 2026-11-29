/**
 * 安全复核 2026-11-29 · L 批内核面回归（L-3）
 *
 * 判据：
 *  - stdio 子进程退出即 settle 在途 pending（不再等 30s send 超时——fail-fast 体验）；
 *  - 行缓冲超帽：无换行长流不崩（丢弃至最后换行留痕——行为烟测）；
 *  - httpClient readAll 16MB 响应上限（静态门）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createStdioClientTransport } from '../src/mcp/stdioClient.ts'

test('L-3 stdio：子进程退出即 settle 在途 pending（error code -32000，快于 30s 超时）', async () => {
  const t = createStdioClientTransport({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => process.exit(0), 150)'],
  })
  const started = Date.now()
  const p = t.send({ jsonrpc: '2.0', id: 7, method: 'tools/list' } as never)
  const res = await p
  const elapsed = Date.now() - started
  assert.equal(res.id, 7, 'pending 按原请求 id 收口')
  assert.equal((res.error as { code: number } | undefined)?.code, -32000, '退出 settle = error 响应形态')
  assert.ok(elapsed < 15_000, `退出即收口（实际 ${elapsed}ms——30s 超时形态已收口）`)
  t.close()
})

test('L-3 stdio：无换行长流超帽不崩（丢弃留痕——行为烟测）', async () => {
  const t = createStdioClientTransport({
    command: process.execPath,
    args: ['-e', 'process.stdout.write("x".repeat(2 * 1024 * 1024)); setTimeout(() => {}, 3000)'],
  })
  // 灌 2MB 无换行流——超 1MB 帽丢弃，进程与 transport 不崩
  await new Promise((r) => setTimeout(r, 800))
  assert.equal(typeof t.alive(), 'boolean')
  t.close()
})

test('L-3 静态门：httpClient readAll 16MB 响应上限在位', () => {
  const src = readFileSync(join(fileURLToPath(import.meta.url), '..', '..', 'src', 'mcp', 'httpClient.ts'), 'utf8')
  assert.match(src, /MAX_HTTP_RESPONSE_BYTES/, 'readAll 响应上限缺失（L-3）')
  assert.match(src, /response over/, '超帽 fail-visible 缺失（L-3）')
})
