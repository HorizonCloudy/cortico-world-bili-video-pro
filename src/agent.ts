/**
 * browser-use Agent sidecar: runs one high-level browser task in the window
 * that is already open. The Python process is stateless; the browser is shared
 * through its CDP endpoint, so the agent works on the same page the pet sees.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** scripts/browser_use_agent.py inside the package. */
export const AGENT_SIDECAR = fileURLToPath(new URL('../scripts/browser_use_agent.py', import.meta.url));

export interface AgentSettings {
  pythonCommand: string;
  model: string;
  apiKey: string;
  maxSteps: number;
  timeoutMs: number;
}

export interface AgentJob {
  task: string;
  cdpUrl: string;
  model: string;
  apiKey: string;
  maxSteps: number;
}

export interface AgentProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  killed: boolean;
  spawnError?: string;
}

/** `python` on Windows, `python3` elsewhere, unless configured. */
export function pythonCommand(configured: string, platform: string = process.platform): string {
  const raw = String(configured ?? '').trim();
  if (raw) return raw;
  return platform === 'win32' ? 'python' : 'python3';
}

/**
 * One job for the sidecar. `maxSteps` from the tool call is capped by the
 * configured ceiling; a missing or silly value falls back to the ceiling.
 */
export function buildAgentJob(task: string, cdpUrl: string, s: AgentSettings, maxSteps?: number): AgentJob {
  const ceiling = Math.max(1, Math.min(50, Math.round(Number(s.maxSteps) || 12)));
  const asked = Math.round(Number(maxSteps));
  return {
    task: String(task ?? '').trim(),
    cdpUrl: String(cdpUrl ?? ''),
    model: String(s.model ?? '').trim(),
    apiKey: String(s.apiKey ?? '').trim(),
    maxSteps: Number.isFinite(asked) && asked > 0 ? Math.min(ceiling, asked) : ceiling,
  };
}

/** The sidecar prints one JSON line; anything else is reported as-is. */
export function parseAgentOutput(stdout: string): { ok: boolean; text: string } {
  const line = String(stdout ?? '').trim().split('\n').filter((l) => l.trim()).pop() ?? '';
  try {
    const j = JSON.parse(line) as { ok?: boolean; result?: string; error?: string };
    if (j.ok) return { ok: true, text: String(j.result ?? '（browser-use 没有返回内容）') };
    return { ok: false, text: String(j.error ?? 'browser-use 运行失败') };
  } catch {
    return { ok: false, text: line || 'browser-use 没有输出' };
  }
}

/** Runs a child process with stdin, capturing output; kills it after `timeoutMs`. */
export function runProcess(command: string, args: string[], input: string, timeoutMs: number): Promise<AgentProcessResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: '', killed: false, spawnError: String((err as Error).message) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let killed = false;
    let spawnError: string | undefined;
    const timer = setTimeout(() => { killed = true; child.kill(); }, Math.max(1000, timeoutMs));
    child.stdout?.setEncoding('utf8').on('data', (c: string) => { stdout += c; });
    child.stderr?.setEncoding('utf8').on('data', (c: string) => { stderr += c; });
    child.on('error', (err) => {
      spawnError = String(err.message);
      clearTimeout(timer);
      // a spawn failure may never emit 'close'; settle here and let 'close' be a no-op
      resolve({ code: null, stdout, stderr, killed, spawnError });
    });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, killed, spawnError }); });
    child.stdin?.on('error', () => { /* the process may exit before reading */ });
    child.stdin?.end(input);
  });
}

/** Runs one browser-use task; every failure comes back as readable Chinese text. */
export async function runBrowserUseAgent(opts: {
  task: string;
  cdpUrl: string;
  settings: AgentSettings;
  maxSteps?: number;
  platform?: string;
}): Promise<{ ok: boolean; text: string }> {
  const job = buildAgentJob(opts.task, opts.cdpUrl, opts.settings, opts.maxSteps);
  const py = pythonCommand(opts.settings.pythonCommand, opts.platform);
  const timeoutMs = Math.max(10_000, Number(opts.settings.timeoutMs) || 300_000);
  const r = await runProcess(py, [AGENT_SIDECAR], JSON.stringify(job), timeoutMs);
  if (r.spawnError) {
    return { ok: false, text: `找不到 Python（${py}）：在 Agent 配置里填「Python 命令」，或先装 Python 3.11+。` };
  }
  const parsed = parseAgentOutput(r.stdout);
  if (parsed.ok) return parsed;
  if (r.killed) return { ok: false, text: `browser-use 超过 ${Math.round(timeoutMs / 1000)} 秒没跑完，已终止。` };
  if (parsed.text && parsed.text !== 'browser-use 没有输出') return parsed;
  const tail = (r.stderr || '').trim().split('\n').slice(-3).join(' ').slice(0, 300);
  return { ok: false, text: `browser-use 运行失败：${tail || `Python 退出码 ${r.code}`}` };
}
