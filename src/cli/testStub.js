// TEST-ONLY deterministic stub for `devfix fix`.
//
// This module is ONLY used when the user explicitly passes the hidden
// `--test-stub <file>` flag on the command line. It is never enabled by
// environment variables or config files, so a cloned project's `.env`
// (loaded via dotenv) cannot turn it on. When active it prints a loud
// warning to stderr, replaces Docker with a local shell confined to the
// staging directory, and replaces the LLM with fixed scripted responses
// from a JSON file. Production behaviour without the flag is unchanged.
//
// Stub file format:
// {
//   "maxIterations": 5,              // optional, default 15
//   "defaultTimeoutMs": 10000,       // optional, tool-command timeout
//   "verifierTimeoutMs": 15000,      // optional, verifier timeout
//   "responses": [
//     { "content": "done" },
//     { "toolCalls": [{ "name": "patch_file", "arguments": { ... } }] },
//     { "toolCalls": [{ "name": "read_file", "arguments": "{bad json" }] },
//     { "error": { "message": "rate limited", "status": 429 } }
//   ]
// }
// `arguments` may be an object (JSON-encoded) or a raw string (passed
// through untouched, for malformed-tool-call tests). Exhausting the
// scripted responses throws a deterministic provider error.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';

export function loadTestStub(stubFile, projectPath) {
  const absStub = path.resolve(stubFile);
  const absProject = path.resolve(projectPath);
  if (absStub === absProject || absStub.startsWith(absProject + path.sep)) {
    throw new Error('--test-stub file must live outside the project directory');
  }
  const script = JSON.parse(fs.readFileSync(absStub, 'utf-8'));
  if (!script || !Array.isArray(script.responses)) {
    throw new Error('--test-stub file must be JSON with a "responses" array');
  }
  console.error(
    '⚠ TEST STUB MODE (--test-stub): Docker and the LLM are DISABLED. ' +
      'Scripted responses run in a local shell inside the staging directory only. ' +
      'Never use this for a real repair.'
  );
  return script;
}

export class ScriptedProvider {
  constructor(script) {
    this.providerType = 'test-stub';
    this.modelName = 'test-stub';
    this.responses = [...script.responses];
    this.calls = 0;
  }

  async chat() {
    this.calls++;
    const next = this.responses.shift();
    if (!next) {
      const err = new Error('Test stub exhausted: no scripted response left');
      err.status = 500;
      throw err;
    }
    if (next.error) {
      const err = new Error(next.error.message || 'Scripted provider error');
      if (next.error.status) err.status = next.error.status;
      throw err;
    }
    return {
      content: next.content || '',
      toolCalls: (next.toolCalls || []).map((tc, idx) => ({
        id: tc.id || `stub_call_${this.calls}_${idx}`,
        name: tc.name,
        arguments:
          typeof tc.arguments === 'string'
            ? tc.arguments
            : JSON.stringify(tc.arguments ?? {}),
      })),
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }
}

// Local stand-in for DockerSandbox with the same execute/executeArgs
// result shape. Commands run with cwd = staging dir; the sandbox path
// /app is translated to the staging dir so tool scripts (which check
// resolved paths stay under /app) work unchanged. This is NOT a security
// boundary — that is exactly why it requires the explicit flag above.
export class LocalStubSandbox {
  constructor({ hostMountPath, defaultTimeout = 10000 } = {}) {
    this.name = 'test-stub-sandbox';
    // Resolve symlinks (macOS /var -> /private/var) so the /app escape
    // check in tool scripts compares real paths on both sides.
    try { this.hostMountPath = fs.realpathSync(hostMountPath); }
    catch { this.hostMountPath = hostMountPath; }
    this.defaultTimeout = defaultTimeout;
  }

  async start() {}
  async stop() {}

  _translate(text) {
    return String(text).split('/app').join(this.hostMountPath);
  }

  async execute(command, timeoutMs = this.defaultTimeout) {
    return this._run(['-c', this._translate(command)], timeoutMs);
  }

  async executeArgs(script, scriptArgs = [], timeoutMs = this.defaultTimeout) {
    const args = scriptArgs.map((a) => this._translate(a));
    return this._run(['-c', this._translate(script), '_', ...args], timeoutMs);
  }

  _run(shArgs, timeoutMs) {
    const start = Date.now();
    return new Promise((resolve) => {
      const child = spawn('/bin/sh', shArgs, {
        cwd: this.hostMountPath,
        detached: true,
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          HOME: this.hostMountPath,
          TMPDIR: this.hostMountPath,
        },
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }, timeoutMs);
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          exit_code: 1,
          stdout,
          stderr: stderr || err.message,
          timeout: false,
          duration_ms: Date.now() - start,
        });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({
          exit_code: timedOut ? 124 : (code ?? 1),
          stdout,
          stderr,
          timeout: timedOut,
          duration_ms: Date.now() - start,
        });
      });
    });
  }
}
