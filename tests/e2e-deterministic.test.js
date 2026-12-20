// Deterministic end-to-end tests for the `devfix fix` trust flow.
//
// No Docker, no network, no real LLM: the CLI is spawned with the hidden
// --test-stub flag (see src/cli/testStub.js), which swaps Docker for a
// local shell confined to the staging dir and the LLM for fixed scripted
// responses. Every test asserts exit code + output + filesystem state.
//
// Interactive approval prompts need a real TTY (the CLI checks
// stdin.isTTY && stdout.isTTY), so those run under a small python3 pty
// helper and are skipped (honestly, via t.skip) if python3 is absent.
// Non-interactive paths are spawned with plain pipes.
//
// Scenario ids (B/C/D/E/F) map to the deterministic test matrix.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { spawn, spawnSync } from 'child_process';
import { StagingWorkspace } from '../src/workspace/Staging.js';
import { LocalStubSandbox } from '../src/cli/testStub.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { createExecuteCommand } from '../src/tools/execute.js';

const devfixBin = path.resolve('bin/devfix');
const HAS_PYTHON3 = spawnSync('python3', ['--version']).status === 0;

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');

async function makeProject(t, files = {}) {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'devfix-e2e-'));
  const projectDir = path.join(tmpRoot, 'project');
  const rollbackDir = path.join(tmpRoot, 'rollbacks');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'index.js'), 'console.log("broken");\n', 'utf8');
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(projectDir, name)), { recursive: true });
    await fs.writeFile(path.join(projectDir, name), content);
  }
  t.after(async () => { await fs.rm(tmpRoot, { recursive: true, force: true }); });
  return { tmpRoot, projectDir, rollbackDir };
}

async function writeStub(tmpRoot, script) {
  const stubFile = path.join(tmpRoot, 'stub.json');
  await fs.writeFile(stubFile, JSON.stringify(script), 'utf8');
  return stubFile;
}

function cleanEnv(rollbackDir, extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/(_API_KEY|LLM_|GEMINI|OPENAI|DEEPSEEK)/.test(k)) delete env[k];
  }
  return {
    ...env,
    DEVFIX_ROLLBACK_DIR: rollbackDir,
    DEVFIX_TELEMETRY: '0',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    ...extra,
  };
}

function runCli(args, { cwd, env, input = '' }) {
  return new Promise((resolve) => {
    const child = spawn('node', [devfixBin, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr) }));
    child.stdin.end(input);
  });
}

const PTY_HELPER = `
import os, pty, select, sys, json, time
answers = json.loads(sys.argv[1])
cmd = sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
out = b""
buf = b""
deadline = time.time() + 25
status = None
while True:
    if time.time() > deadline:
        os.kill(pid, 9)
        break
    r, _, _ = select.select([fd], [], [], 0.2)
    if fd in r:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            break
        out += chunk
        buf += chunk
        if answers and b"[y/N]" in buf:
            os.write(fd, (answers.pop(0) + "\\n").encode())
            buf = b""
    done, st = os.waitpid(pid, os.WNOHANG)
    if done:
        # drain anything left
        try:
            while True:
                r, _, _ = select.select([fd], [], [], 0.1)
                if fd not in r:
                    break
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                out += chunk
        except OSError:
            pass
        status = st
        break
if status is None:
    _, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
sys.stdout.buffer.flush()
sys.exit(os.waitstatus_to_exitcode(status))
`;

async function runPty(t, args, answers, { cwd, env }) {
  if (!HAS_PYTHON3) {
    t.skip('python3 not available for pty helper');
    return null;
  }
  const helper = path.join(cwd, 'pty-helper.py');
  await fs.writeFile(helper, PTY_HELPER, 'utf8');
  return new Promise((resolve) => {
    const child = spawn(
      'python3',
      [helper, JSON.stringify(answers), 'node', devfixBin, ...args],
      { cwd, env }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr) }));
  });
}

// Scripted agent responses
const patchIndex = (replacement = 'console.log("fixed");') => ({
  toolCalls: [{
    name: 'patch_file',
    arguments: { filepath: 'index.js', start_line: 1, end_line: 1, replacement },
  }],
});
const execCmd = (command) => ({
  toolCalls: [{ name: 'execute_command', arguments: { command } }],
});
const readFile = (filepath) => ({
  toolCalls: [{ name: 'read_file', arguments: { filepath } }],
});
// Agent creates a brand-new .env in staging (patch_file rightly refuses
// sensitive paths, so a real agent would use execute_command) and fixes index.js.
const createEnvAndFix = (envBody = 'STUB_KEY=stub-value-not-real') => [
  execCmd(`printf '%s\\n' '${envBody}' > .env`),
  patchIndex(),
];

function fixArgs(projectDir, stubFile, extra = [], verify = 'grep -q fixed index.js') {
  return ['fix', projectDir, '--verify', verify, '--test-stub', stubFile, ...extra];
}

const indexContent = (projectDir) => fs.readFile(path.join(projectDir, 'index.js'), 'utf8');
const exists = async (p) => { try { await fs.lstat(p); return true; } catch { return false; } };

// ---------------------------------------------------------------- B: approval

test('B1: interactive y applies, diff printed BEFORE approval prompt', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runPty(t, fixArgs(projectDir, stub), ['y'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  if (!res) return;
  assert.strictEqual(res.code, 0, res.stdout);
  const diffAt = res.stdout.indexOf('STAGING DIFF');
  const promptAt = res.stdout.indexOf('Apply these verified changes');
  assert(diffAt !== -1 && promptAt !== -1 && diffAt < promptAt, 'diff must precede prompt');
  assert(res.stdout.includes('console.log("fixed")'), 'diff shows the actual change');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

for (const [label, answer] of [['n', 'n'], ['empty (Enter)', ''], ['garbage', 'maybe']]) {
  test(`B2: interactive ${label} applies nothing`, async (t) => {
    const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
    const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
    const res = await runPty(t, fixArgs(projectDir, stub), [answer], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
    if (!res) return;
    assert.strictEqual(res.code, 0, res.stdout);
    assert(res.stdout.includes('NOT applied'), res.stdout);
    assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
    assert.strictEqual((await StagingWorkspace.listRollbacks(rollbackDir)).length, 0);
  });
}

test('B3: interactive "yes" (full word) applies', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runPty(t, fixArgs(projectDir, stub), ['yes'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  if (!res) return;
  assert.strictEqual(res.code, 0, res.stdout);
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('B4: --diff --yes shows diff before applying, never prompts', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runCli(fixArgs(projectDir, stub, ['--diff', '--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert(!res.stdout.includes('[y/N]'), 'must not prompt');
  const diffAt = res.stdout.indexOf('STAGING DIFF');
  const appliedAt = res.stdout.indexOf('Changes applied');
  assert(diffAt !== -1 && appliedAt !== -1 && diffAt < appliedAt, 'diff before apply');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('B5: --yes alone applies without prompting (non-TTY)', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert(!res.stdout.includes('[y/N]'));
  assert(res.stdout.includes('Rollback ID:'));
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('B6: --dry-run --yes never writes and creates no rollback', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runCli(fixArgs(projectDir, stub, ['--dry-run', '--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert(res.stdout.includes('Dry-run mode: original project was NOT modified'));
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
  assert.strictEqual((await StagingWorkspace.listRollbacks(rollbackDir)).length, 0);
});

test('B7: --dry-run interactive never prompts and never writes', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runPty(t, fixArgs(projectDir, stub, ['--dry-run']), [], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  if (!res) return;
  assert.strictEqual(res.code, 0, res.stdout);
  assert(!res.stdout.includes('[y/N]'), 'dry-run must not prompt');
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

test('B8: --json without --yes never prompts and never applies', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runCli(fixArgs(projectDir, stub, ['--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir), input: 'y\n' });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.success, true);
  assert.strictEqual(report.applied, false);
  assert.strictEqual(report.rollbackId, null);
  assert.deepStrictEqual(report.diff.modified, ['index.js']);
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

test('B9: --json --yes applies and reports rollbackId', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runCli(fixArgs(projectDir, stub, ['--json', '--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.applied, true);
  assert(report.rollbackId, 'rollbackId reported');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('B10: non-TTY stdin "y" without --yes applies nothing', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runCli(fixArgs(projectDir, stub), { cwd: tmpRoot, env: cleanEnv(rollbackDir), input: 'y\n' });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert(res.stdout.includes('NOT applied (explicit approval required'));
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

test('B11: --test-stub is hidden from fix --help and refused inside project', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const help = await runCli(['fix', '--help'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(help.code, 0);
  assert(!help.stdout.includes('--test-stub'), 'test stub flag must stay hidden');

  const insideStub = path.join(projectDir, 'stub.json');
  await fs.writeFile(insideStub, JSON.stringify({ responses: [patchIndex()] }), 'utf8');
  const res = await runCli(fixArgs(projectDir, insideStub, ['--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 2, res.stdout + res.stderr);
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

// P1 bug: `fix --yes` in a TTY without --diff reached the .env consent
// prompt saying "key names shown above" when no diff had been shown.
test('P1/C1: --yes TTY without --diff shows diff (key names only) BEFORE .env consent prompt', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: createEnvAndFix() });
  const res = await runPty(t, fixArgs(projectDir, stub, ['--yes']), ['y'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  if (!res) return;
  assert.strictEqual(res.code, 0, res.stdout);
  const promptAt = res.stdout.indexOf('Create it in');
  assert(promptAt !== -1, 'env consent prompt expected');
  const beforePrompt = res.stdout.slice(0, promptAt);
  assert(beforePrompt.includes('STAGING DIFF'), 'diff must be printed before .env consent prompt');
  assert(beforePrompt.includes('STUB_KEY'), 'key names shown before prompt');
  assert(!res.stdout.includes('stub-value-not-real'), '.env values never printed');
  assert(await exists(path.join(projectDir, '.env')), 'consent y creates .env');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

// ------------------------------------------------------------------ C: .env

test('C2: .env consent yes (interactive y/y) creates .env mode 0600, values never printed', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: createEnvAndFix() });
  const res = await runPty(t, fixArgs(projectDir, stub), ['y', 'y'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  if (!res) return;
  assert.strictEqual(res.code, 0, res.stdout);
  assert(!res.stdout.includes('stub-value-not-real'));
  const envStat = await fs.stat(path.join(projectDir, '.env'));
  assert.strictEqual(envStat.mode & 0o777, 0o600);
  assert.strictEqual(await fs.readFile(path.join(projectDir, '.env'), 'utf8'), 'STUB_KEY=stub-value-not-real\n');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('C3: .env consent no (interactive y/n) applies rest, skips .env with report', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: createEnvAndFix() });
  const res = await runPty(t, fixArgs(projectDir, stub), ['y', 'n'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  if (!res) return;
  assert.strictEqual(res.code, 0, res.stdout);
  assert(res.stdout.includes('Skipped .env'), res.stdout);
  assert(!(await exists(path.join(projectDir, '.env'))));
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('C4: --yes alone (non-TTY) skips .env, applies rest, reports skip', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: createEnvAndFix() });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.applied, true);
  assert(report.skippedSensitive.some((s) => s.path === '.env'), 'skip reported in JSON');
  assert(!(await exists(path.join(projectDir, '.env'))));
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
  assert(!res.stdout.includes('stub-value-not-real'));
});

test('C5: --allow-env-create with --yes creates .env 0600, values absent from output', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: createEnvAndFix() });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--allow-env-create', '--diff']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert(res.stdout.includes('STUB_KEY'), 'key name in diff');
  assert(!(res.stdout + res.stderr).includes('stub-value-not-real'), 'value never printed');
  const envStat = await fs.stat(path.join(projectDir, '.env'));
  assert.strictEqual(envStat.mode & 0o777, 0o600);
});

test('C6: existing .env content and mtime untouched even with --allow-env-create', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t, { '.env': 'ORIGINAL=keep-me\n' });
  const oldTime = new Date('2020-01-02T03:04:05Z');
  await fs.utimes(path.join(projectDir, '.env'), oldTime, oldTime);
  const stub = await writeStub(tmpRoot, { responses: createEnvAndFix('REPLACED=nope') });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--allow-env-create']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert.strictEqual(await fs.readFile(path.join(projectDir, '.env'), 'utf8'), 'ORIGINAL=keep-me\n');
  const envStat = await fs.stat(path.join(projectDir, '.env'));
  assert.strictEqual(envStat.mtime.getTime(), oldTime.getTime(), 'mtime untouched');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('C7: .env symlink to outside file is never followed or replaced', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const outside = path.join(tmpRoot, 'outside.env');
  await fs.writeFile(outside, 'OUTSIDE=keep\n', 'utf8');
  await fs.symlink(outside, path.join(projectDir, '.env'));
  const stub = await writeStub(tmpRoot, { responses: createEnvAndFix('NEW=nope') });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--allow-env-create']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert.strictEqual(await fs.readFile(outside, 'utf8'), 'OUTSIDE=keep\n');
  assert((await fs.lstat(path.join(projectDir, '.env'))).isSymbolicLink(), 'symlink intact');
});

test('C8: .env.local, .env.production and nested sub/.env are never written', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, {
    responses: [
      execCmd("printf 'A=1\\n' > .env.local; printf 'B=2\\n' > .env.production; mkdir -p sub; printf 'C=3\\n' > sub/.env"),
      patchIndex(),
    ],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--allow-env-create', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  for (const p of ['.env.local', '.env.production', 'sub/.env']) {
    assert(!(await exists(path.join(projectDir, p))), `${p} must not be written`);
    assert(report.skippedSensitive.some((s) => s.path === p), `${p} skip reported`);
  }
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('C9: staging .env symlink is skipped, never applied', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, {
    responses: [execCmd('ln -s index.js .env'), patchIndex()],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--allow-env-create', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert(report.skippedSensitive.some((s) => s.path === '.env'));
  assert(!(await exists(path.join(projectDir, '.env'))));
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('C10/F: rollback removes created .env and restores index; pre-existing .env kept', async (t) => {
  // Created .env is removed by rollback.
  const a = await makeProject(t);
  const stubA = await writeStub(a.tmpRoot, { responses: createEnvAndFix() });
  const applied = await runCli(fixArgs(a.projectDir, stubA, ['--yes', '--allow-env-create', '--json']), { cwd: a.tmpRoot, env: cleanEnv(a.rollbackDir) });
  assert.strictEqual(applied.code, 0, applied.stdout + applied.stderr);
  const { rollbackId } = JSON.parse(applied.stdout);
  const rolled = await runCli(['rollback', rollbackId, '--json'], { cwd: a.tmpRoot, env: cleanEnv(a.rollbackDir) });
  assert.strictEqual(rolled.code, 0, rolled.stdout + rolled.stderr);
  assert(!(await exists(path.join(a.projectDir, '.env'))), 'created .env removed');
  assert.strictEqual(await indexContent(a.projectDir), 'console.log("broken");\n');

  // Pre-existing .env survives apply + rollback untouched.
  const b = await makeProject(t, { '.env': 'ORIGINAL=keep-me\n' });
  const stubB = await writeStub(b.tmpRoot, { responses: [patchIndex()] });
  const appliedB = await runCli(fixArgs(b.projectDir, stubB, ['--yes', '--json']), { cwd: b.tmpRoot, env: cleanEnv(b.rollbackDir) });
  const idB = JSON.parse(appliedB.stdout).rollbackId;
  const rolledB = await runCli(['rollback', idB], { cwd: b.tmpRoot, env: cleanEnv(b.rollbackDir) });
  assert.strictEqual(rolledB.code, 0, rolledB.stdout + rolledB.stderr);
  assert.strictEqual(await fs.readFile(path.join(b.projectDir, '.env'), 'utf8'), 'ORIGINAL=keep-me\n');
  assert.strictEqual(await indexContent(b.projectDir), 'console.log("broken");\n');
});

test('C11/F: apply failure (added file vs existing directory) leaves project pristine, clean error, exit 1', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  // added2.txt is a directory in the original project. The agent replaces
  // its staging copy with a file, so apply fails part-way (renaming a file
  // onto a directory). Automatic rollback must restore the pristine
  // project AND must not delete the pre-existing added2.txt directory
  // (it is listed as "added" in the snapshot but was never written by us).
  // (.env is written last, so it must never be reached.)
  await fs.mkdir(path.join(projectDir, 'added2.txt'));
  const stub = await writeStub(tmpRoot, {
    responses: [
      execCmd("printf 'one\\n' > added1.txt; rm -rf added2.txt; printf 'two\\n' > added2.txt; printf 'K=v\\n' > .env"),
      patchIndex(),
    ],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--allow-env-create']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 1, res.stdout + res.stderr);
  assert(!/^\s+at\s/m.test(res.stdout + res.stderr), 'no stack trace dumped');
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n', 'modified file restored');
  assert(!(await exists(path.join(projectDir, 'added1.txt'))), 'added file rolled back');
  assert(!(await exists(path.join(projectDir, '.env'))), '.env not left behind');
  assert((await fs.lstat(path.join(projectDir, 'added2.txt'))).isDirectory(), 'original directory intact');
});

test('C12/F: true partial write failure auto-rolls-back earlier writes', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t, { sub: 'i am a file\n' });
  // Agent turns staging file `sub` into a directory with sub/new.txt.
  // Apply writes added1.txt, then fails creating sub/ (a file in the
  // original); automatic rollback must remove added1.txt and restore all.
  const stub = await writeStub(tmpRoot, {
    responses: [
      execCmd("printf 'one\\n' > added1.txt; rm sub; mkdir sub; printf 'two\\n' > sub/new.txt; printf 'K=v\\n' > .env"),
      patchIndex(),
    ],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--allow-env-create']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 1, res.stdout + res.stderr);
  assert(!/^\s+at\s/m.test(res.stdout + res.stderr), 'no stack trace dumped');
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
  assert(!(await exists(path.join(projectDir, 'added1.txt'))), 'earlier write rolled back');
  assert(!(await exists(path.join(projectDir, '.env'))), '.env not left behind');
  assert.strictEqual(await fs.readFile(path.join(projectDir, 'sub'), 'utf8'), 'i am a file\n');
});

// ------------------------------------------------------------- E: agent loop

test('E1: verify pass after read+patch succeeds, applied, 2 iterations', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [readFile('index.js'), patchIndex()] });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.success, true);
  assert.strictEqual(report.applied, true);
  assert.strictEqual(report.metrics.iterations, 2);
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('E2: verify fail means no success and nothing applied even with --yes', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, {
    maxIterations: 2,
    responses: [patchIndex('console.log("still-broken");'), patchIndex('console.log("also-broken");')],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 1, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.success, false);
  assert.strictEqual(report.applied, false);
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
  assert.strictEqual((await StagingWorkspace.listRollbacks(rollbackDir)).length, 0);
});

test('E3: verifier timeout fails the run, nothing applied, does not hang', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, {
    maxIterations: 2,
    verifierTimeoutMs: 300,
    responses: [patchIndex(), { content: 'I think it is done' }],
  });
  const started = Date.now();
  const res = await runCli(fixArgs(projectDir, stub, ['--yes'], 'sleep 5'), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  const elapsed = Date.now() - started;
  assert.strictEqual(res.code, 1, res.stdout + res.stderr);
  assert(elapsed < 8000, `verifier timeout must cut the sleep (took ${elapsed}ms)`);
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

test('E4: tool command timeout is reported to agent, agent recovers and fixes', async (t) => {
  // Exact tool-level assertion with an injected short timeout.
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const sandbox = new LocalStubSandbox({ hostMountPath: projectDir, defaultTimeout: 300 });
  const executeCommand = createExecuteCommand(sandbox);
  const timedOut = await executeCommand({ command: 'sleep 5' });
  assert.strictEqual(timedOut.success, false);
  assert(timedOut.responseStr.includes('COMMAND_TIMEOUT'), timedOut.responseStr);

  // CLI-level: same timeout inside the loop, then a correct patch wins.
  const stub = await writeStub(tmpRoot, {
    defaultTimeoutMs: 300,
    responses: [execCmd('sleep 5'), patchIndex()],
  });
  const started = Date.now();
  const res = await runCli(fixArgs(projectDir, stub, ['--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert(Date.now() - started < 8000, 'tool timeout must cut the sleep');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('E5: max iterations stops the loop, exit 1, nothing applied', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t, { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
  const stub = await writeStub(tmpRoot, {
    maxIterations: 3,
    responses: [readFile('a.txt'), readFile('b.txt'), readFile('c.txt')],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 1, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.status, 'MAX_ITERATIONS');
  assert.strictEqual(report.applied, false);
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

for (const [label, status] of [['429 rate limit', 429], ['401 auth', 401], ['500 server', 500]]) {
  test(`E6: provider error ${label} ends run, exit 1, nothing applied`, async (t) => {
    const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
    const stub = await writeStub(tmpRoot, {
      responses: [{ error: { message: `scripted ${status}`, status } }],
    });
    const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
    assert.strictEqual(res.code, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.status, 'PROVIDER_ERROR');
    assert.strictEqual(report.applied, false);
    assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
  });
}

test('E7: malformed tool call is fed back, agent recovers and fixes', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, {
    responses: [
      { toolCalls: [{ name: 'patch_file', arguments: '{not json' }] },
      patchIndex(),
    ],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('E8: no-change healthy project succeeds, applies nothing, no rollback', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t, { 'index.js': 'console.log("fixed");\n' });
  const before = await fs.stat(path.join(projectDir, 'index.js'));
  const stub = await writeStub(tmpRoot, { responses: [{ content: 'Already healthy' }] });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.success, true);
  assert.strictEqual(report.applied, false);
  assert.strictEqual(report.diff.hasChanges, false);
  assert.strictEqual((await fs.stat(path.join(projectDir, 'index.js'))).mtime.getTime(), before.mtime.getTime());
  assert.strictEqual((await StagingWorkspace.listRollbacks(rollbackDir)).length, 0);
});

test('E9: exhausted stub script is a deterministic provider error', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [readFile('index.js')] });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 1, res.stdout + res.stderr);
  assert.strictEqual(JSON.parse(res.stdout).status, 'PROVIDER_ERROR');
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

// ------------------------------------------------------- F: rollback/history

test('F1: rollback restores byte-identical files (binary, CRLF, deleted, added)', async (t) => {
  const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x0d, 0x0a, 0x41]);
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t, {
    'data.bin': binary,
    'crlf.txt': 'line1\r\nline2\r\n',
    'deleted.txt': 'to be deleted\n',
  });
  await fs.chmod(path.join(projectDir, 'crlf.txt'), 0o640);
  const stub = await writeStub(tmpRoot, {
    responses: [
      execCmd("printf 'changed' > data.bin; printf 'changed\\n' > crlf.txt; rm deleted.txt; printf 'new\\n' > added.txt"),
      patchIndex(),
    ],
  });
  const applied = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(applied.code, 0, applied.stdout + applied.stderr);
  const { rollbackId } = JSON.parse(applied.stdout);
  assert.strictEqual(await fs.readFile(path.join(projectDir, 'data.bin'), 'utf8'), 'changed');

  const rolled = await runCli(['rollback', rollbackId], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(rolled.code, 0, rolled.stdout + rolled.stderr);
  assert.deepStrictEqual(await fs.readFile(path.join(projectDir, 'data.bin')), binary, 'binary byte-identical');
  assert.strictEqual(await fs.readFile(path.join(projectDir, 'crlf.txt'), 'utf8'), 'line1\r\nline2\r\n');
  assert.strictEqual((await fs.stat(path.join(projectDir, 'crlf.txt'))).mode & 0o777, 0o640, 'mode restored');
  assert.strictEqual(await fs.readFile(path.join(projectDir, 'deleted.txt'), 'utf8'), 'to be deleted\n');
  assert(!(await exists(path.join(projectDir, 'added.txt'))), 'added file removed');
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

test('F2: rollback refuses to overwrite user edits without --force, --force restores', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const applied = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  const { rollbackId } = JSON.parse(applied.stdout);

  await fs.writeFile(path.join(projectDir, 'index.js'), 'console.log("user edit");\n', 'utf8');
  const refused = await runCli(['rollback', rollbackId], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(refused.code, 1, refused.stdout + refused.stderr);
  assert((refused.stdout + refused.stderr).includes('--force'));
  assert.strictEqual(await indexContent(projectDir), 'console.log("user edit");\n', 'user edit preserved');

  const forced = await runCli(['rollback', rollbackId, '--force'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(forced.code, 0, forced.stdout + forced.stderr);
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n');
});

test('F3: history and rollback --list show the applied repair', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const applied = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  const { rollbackId } = JSON.parse(applied.stdout);

  const history = await runCli(['history', '--json'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(history.code, 0, history.stdout + history.stderr);
  const entries = JSON.parse(history.stdout);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].rollbackId, rollbackId);
  assert.strictEqual(entries[0].status, 'APPLIED');
  assert.deepStrictEqual(entries[0].files.modified, ['index.js']);

  const list = await runCli(['rollback', '--list'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(list.code, 0);
  assert(list.stdout.includes(rollbackId));
});

test('F4: diff command shows snapshot files (text and JSON)', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const stub = await writeStub(tmpRoot, {
    responses: [execCmd("printf 'new\\n' > added.txt"), patchIndex()],
  });
  const applied = await runCli(fixArgs(projectDir, stub, ['--yes', '--json']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  const { rollbackId } = JSON.parse(applied.stdout);

  const text = await runCli(['diff', '--rollback', rollbackId], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(text.code, 0, text.stdout + text.stderr);
  assert(text.stdout.includes('+ added.txt'));
  assert(text.stdout.includes('~ index.js'));

  const json = await runCli(['diff', '--rollback', rollbackId, '--json'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  const parsed = JSON.parse(json.stdout);
  assert.deepStrictEqual(parsed.files.added, ['added.txt']);
  assert.deepStrictEqual(parsed.files.modified, ['index.js']);
});

test('F5: unknown rollback id is a clean error (rollback and diff), exit 1, no stack', async (t) => {
  const { tmpRoot, rollbackDir } = await makeProject(t);
  for (const args of [['rollback', 'no-such-id-123'], ['diff', '--rollback', 'no-such-id-123']]) {
    const res = await runCli(args, { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
    assert.strictEqual(res.code, 1, res.stdout + res.stderr);
    assert((res.stdout + res.stderr).includes('not found'));
    assert(!/^\s+at\s/m.test(res.stdout + res.stderr), 'no stack trace');
  }
  const traversal = await runCli(['rollback', '../../etc'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(traversal.code, 1);
  assert((traversal.stdout + traversal.stderr).includes('Invalid rollback ID'));
});

// ------------------------------------------------------------------ D: safety

test('D1: tools block traversal and sensitive patch/read (exact, in-process)', async (t) => {
  const { tmpRoot, projectDir } = await makeProject(t, { '.env': 'K=stub-value-not-real\n' });
  const outside = path.join(tmpRoot, 'outside.txt');
  await fs.writeFile(outside, 'OUTSIDE\n', 'utf8');
  const registry = new ToolRegistry(new LocalStubSandbox({ hostMountPath: projectDir }));

  const attempts = [
    ['patch_file', { filepath: '../outside.txt', start_line: 1, end_line: 1, replacement: 'pwned' }],
    ['patch_file', { filepath: '/etc/passwd', start_line: 1, end_line: 1, replacement: 'pwned' }],
    ['patch_file', { filepath: '.env', start_line: 1, end_line: 1, replacement: 'K=pwned' }],
    ['read_file', { filepath: '../outside.txt' }],
    ['read_file', { filepath: '.env' }],
    ['read_file', { filepath: '/app/../outside.txt' }],
  ];
  for (const [name, args] of attempts) {
    const res = await registry.executeTool(name, args);
    assert.strictEqual(res.success, false, `${name} ${args.filepath} must be blocked`);
    assert(!String(res.responseStr).includes('stub-value-not-real'), 'secret never returned');
  }
  assert.strictEqual(await fs.readFile(outside, 'utf8'), 'OUTSIDE\n');
  assert.strictEqual(await fs.readFile(path.join(projectDir, '.env'), 'utf8'), 'K=stub-value-not-real\n');
});

test('D2: agent traversal/sensitive attempts fail, correct patch still applies', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t, { '.env': 'ORIGINAL=keep-me\n' });
  const outside = path.join(tmpRoot, 'outside.txt');
  await fs.writeFile(outside, 'OUTSIDE\n', 'utf8');
  const stub = await writeStub(tmpRoot, {
    responses: [
      { toolCalls: [{ name: 'patch_file', arguments: { filepath: '../outside.txt', start_line: 1, end_line: 1, replacement: 'pwned' } }] },
      readFile('.env'),
      patchIndex(),
    ],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert.strictEqual(await fs.readFile(outside, 'utf8'), 'OUTSIDE\n');
  assert.strictEqual(await fs.readFile(path.join(projectDir, '.env'), 'utf8'), 'ORIGINAL=keep-me\n');
  assert(!res.stdout.includes('keep-me'), '.env value never printed');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('D3: staging symlink escaping project blocks apply, clean error exit 1, nothing applied', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const outside = path.join(tmpRoot, 'outside.txt');
  await fs.writeFile(outside, 'OUTSIDE\n', 'utf8');
  const stub = await writeStub(tmpRoot, {
    responses: [execCmd(`ln -s ${outside} evil.txt`), patchIndex()],
  });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 1, res.stdout + res.stderr);
  assert((res.stdout + res.stderr).toLowerCase().includes('unsafe symlink'));
  assert(!/^\s+at\s/m.test(res.stdout + res.stderr), 'no stack trace dumped');
  assert.strictEqual(await indexContent(projectDir), 'console.log("broken");\n', 'nothing applied');
  assert(!(await exists(path.join(projectDir, 'evil.txt'))));
  assert.strictEqual(await fs.readFile(outside, 'utf8'), 'OUTSIDE\n');
});

test('D4: external symlink in original project is excluded and left intact on apply', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const outside = path.join(tmpRoot, 'outside.txt');
  await fs.writeFile(outside, 'OUTSIDE\n', 'utf8');
  await fs.symlink(outside, path.join(projectDir, 'leak.txt'));
  const stub = await writeStub(tmpRoot, { responses: [patchIndex()] });
  const res = await runCli(fixArgs(projectDir, stub, ['--yes']), { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.strictEqual(res.code, 0, res.stdout + res.stderr);
  assert(res.stdout.includes('Blocked unsafe external symlinks: leak.txt'));
  assert((await fs.lstat(path.join(projectDir, 'leak.txt'))).isSymbolicLink());
  assert.strictEqual(await fs.readFile(outside, 'utf8'), 'OUTSIDE\n');
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
});

test('A6b: fix with no args mentions missing project', async (t) => {
  const { tmpRoot, rollbackDir } = await makeProject(t);
  const res = await runCli(['fix'], { cwd: tmpRoot, env: cleanEnv(rollbackDir) });
  assert.notStrictEqual(res.code, 0, res.stdout + res.stderr);
  assert(/missing.*project/i.test(res.stdout + res.stderr), 'error should mention missing project: ' + res.stdout + res.stderr);
});

test('D5: tools work when staging mount path is a symlink (macOS /var -> /private/var)', async (t) => {
  const { tmpRoot, projectDir } = await makeProject(t);
  const linkDir = path.join(tmpRoot, 'link-to-project');
  await fs.symlink(projectDir, linkDir, 'dir');
  const registry = new ToolRegistry(new LocalStubSandbox({ hostMountPath: linkDir }));
  const read = await registry.executeTool('read_file', { filepath: 'index.js' });
  assert.strictEqual(read.success, true, read.responseStr);
  const patch = await registry.executeTool('patch_file', {
    filepath: 'index.js', start_line: 1, end_line: 1, replacement: 'console.log("fixed");',
  });
  assert.strictEqual(patch.success, true, patch.responseStr);
  assert.strictEqual(await indexContent(projectDir), 'console.log("fixed");\n');
  // Escape through a symlinked file must still be blocked.
  const outside = path.join(tmpRoot, 'outside.txt');
  await fs.writeFile(outside, 'OUTSIDE\n', 'utf8');
  await fs.symlink(outside, path.join(projectDir, 'evil.txt'));
  const escape = await registry.executeTool('read_file', { filepath: 'evil.txt' });
  assert.strictEqual(escape.success, false, 'symlink escape must stay blocked');
  assert(!String(escape.responseStr).includes('OUTSIDE'));
});
