import { describe, expect, it } from 'vitest'
import { buildAgentJob, parseAgentOutput, pythonCommand, runProcess, type AgentSettings } from '../src/agent.ts'

/**
 * browser-use Agent 支线的单元测试：不装 browser-use、不起真代理。
 * 纯函数直接测；进程层用 node 自己当假侧车。
 */

const SETTINGS: AgentSettings = { pythonCommand: '', model: 'bu-4.0-mini', apiKey: ' bu_x ', maxSteps: 12, timeoutMs: 300_000 }

describe('pythonCommand', () => {
  it('按平台给默认值，配置优先', () => {
    expect(pythonCommand('', 'win32')).toBe('python')
    expect(pythonCommand('', 'darwin')).toBe('python3')
    expect(pythonCommand('C:/py/python.exe', 'win32')).toBe('C:/py/python.exe')
  })
})

describe('buildAgentJob', () => {
  it('maxSteps 受配置上限约束', () => {
    expect(buildAgentJob('t', 'http://127.0.0.1:1', SETTINGS, 3).maxSteps).toBe(3)
    expect(buildAgentJob('t', 'http://127.0.0.1:1', SETTINGS, 99).maxSteps).toBe(12)
    expect(buildAgentJob('t', 'http://127.0.0.1:1', SETTINGS).maxSteps).toBe(12)
  })

  it('清理任务文本和密钥', () => {
    expect(buildAgentJob('  t  ', 'u', SETTINGS).task).toBe('t')
    expect(buildAgentJob('t', 'u', SETTINGS).apiKey).toBe('bu_x')
    expect(buildAgentJob('t', 'u', SETTINGS).model).toBe('bu-4.0-mini')
  })
})

describe('parseAgentOutput', () => {
  it('读最后一行 JSON', () => {
    expect(parseAgentOutput('noise\n{"ok":true,"result":"done"}\n')).toEqual({ ok: true, text: 'done' })
    expect(parseAgentOutput('{"ok":false,"error":"boom"}')).toEqual({ ok: false, text: 'boom' })
    expect(parseAgentOutput('plain text')).toEqual({ ok: false, text: 'plain text' })
    expect(parseAgentOutput('')).toEqual({ ok: false, text: 'browser-use 没有输出' })
  })
})

describe('runProcess', () => {
  it('把输入写进 stdin，收 stdout', async () => {
    const r = await runProcess(process.execPath, ['-e', 'process.stdin.on("data", (c) => process.stdout.write(c))'], 'hello', 10_000)
    expect(r.stdout).toBe('hello')
    expect(r.code).toBe(0)
    expect(r.spawnError).toBeUndefined()
  })

  it('不存在的命令给 spawnError', async () => {
    const r = await runProcess('definitely-not-a-command-xyz', [], '', 5000)
    expect(r.spawnError).toContain('ENOENT')
  })

  it('超时会杀掉进程', async () => {
    const r = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], '', 1500)
    expect(r.killed).toBe(true)
  })
})
