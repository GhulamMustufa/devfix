// Round-2 deterministic guardrails (QA + security findings P1-1..P2-10).
// No Docker, no network, no real keys: CLI spawns use an empty PATH so
// `docker` is guaranteed absent, and all secret-looking values are canaries
// assembled at runtime.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { StagingWorkspace, isSensitiveWorkspacePath } from '../src/workspace/Staging.js';
import { DockerSandbox } from '../src/sandbox/Docker.js';
import { redactString } from '../src/security/Redactor.js';
import { TelemetryLogger } from '../src/telemetry/Logger.js';
import { createExecuteCommand } from '../src/tools/execute.js';

const devfixBin = path.resolve('bin/devfix');
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
const CANARY = 'CANARY' + '1234567890abcdefXYZ';

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/(_API_KEY|LLM_|GEMINI|OPENAI|DEEPSEEK|GROQ|ANTHROPIC)/.test(k)) delete env[k];
  }
  return { ...env, DEVFIX_TELEMETRY: '0', NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb', ...extra };
}

function runCli(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [devfixBin, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr) }));
    child.stdin.end('');
  });
}

async function makeTmp(t, prefix = 'devfix-r2-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  return dir;
}

// ---------- P1-1 inspect validation ----------
test('P1-1: inspect nonexistent path and file exit 2 with clear error', async (t) => {
  const tmp = await makeTmp(t);
  const file = path.join(tmp, 'a-file.txt');
  await fs.writeFile(file, 'hi\n');
  for (const target of [path.join(tmp, 'does-not-exist'), file]) {
    const human = await runCli(['inspect', target], { cwd: tmp, env: cleanEnv() });
    assert.strictEqual(human.code, 2, `inspect ${target} should exit 2, got ${human.code}: ${human.stdout} ${human.stderr}`);
    assert.match(human.stderr + human.stdout, /does not exist|not a directory/i);
    assert.doesNotMatch(human.stdout, /READY/);
    const json = await runCli(['inspect', target, '--json'], { cwd: tmp, env: cleanEnv() });
    assert.strictEqual(json.code, 2);
    const parsed = JSON.parse(json.stdout);
    assert.strictEqual(parsed.success, false);
    assert.match(parsed.error, /does not exist|not a directory/i);
  }
});

test('P1-1: inspect empty / no-stack dir is not READY (human + JSON agree)', async (t) => {
  const tmp = await makeTmp(t);
  const empty = path.join(tmp, 'empty');
  const noStack = path.join(tmp, 'nostack');
  await fs.mkdir(empty);
  await fs.mkdir(noStack);
  await fs.writeFile(path.join(noStack, 'README.md'), '# hi\n');
  for (const target of [empty, noStack]) {
    const human = await runCli(['inspect', target], { cwd: tmp, env: cleanEnv() });
    assert.strictEqual(human.code, 0);
    assert.match(human.stdout, /Status:\s*\n\s*UNKNOWN/);
    assert.doesNotMatch(human.stdout, /^\s*READY\s*$/m);
    const json = await runCli(['inspect', target, '--json'], { cwd: tmp, env: cleanEnv() });
    assert.strictEqual(JSON.parse(json.stdout).status, 'UNKNOWN');
  }
});

test('P1-1: inspect valid project stays READY; malformed package.json confidence is not High', async (t) => {
  const tmp = await makeTmp(t);
  const good = path.join(tmp, 'good');
  const bad = path.join(tmp, 'bad');
  await fs.mkdir(good);
  await fs.mkdir(bad);
  await fs.writeFile(path.join(good, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }));
  await fs.writeFile(path.join(bad, 'package.json'), '{ not json !!!');
  const goodJson = JSON.parse((await runCli(['inspect', good, '--json'], { cwd: tmp, env: cleanEnv() })).stdout);
  assert.strictEqual(goodJson.status, 'READY');
  assert.strictEqual(goodJson.confidence, 'High');
  const badRun = await runCli(['inspect', bad, '--json'], { cwd: tmp, env: cleanEnv() });
  const badJson = JSON.parse(badRun.stdout);
  assert.notStrictEqual(badJson.confidence, 'High', 'malformed package.json must not report High confidence');
  assert.match(JSON.stringify(badJson.evidence), /could not be parsed/);
});

// ---------- P1-2 benchmark exit code ----------
test('P1-2: benchmarkExitCode helper — all crash nonzero, partial verified success stays 0', async () => {
  const runner = await import('../src/benchmark/Runner.js');
  assert.strictEqual(typeof runner.benchmarkExitCode, 'function', 'Runner must export benchmarkExitCode');
  assert.notStrictEqual(runner.benchmarkExitCode([{ finalStatus: 'CRASH' }]), 0);
  assert.notStrictEqual(runner.benchmarkExitCode([{ finalStatus: 'CRASH' }, { finalStatus: 'CRASH' }]), 0);
  assert.strictEqual(runner.benchmarkExitCode([
    { finalStatus: 'SUCCESS' }, { finalStatus: 'SUCCESS' }, { finalStatus: 'SUCCESS' },
    { finalStatus: 'CRASH' }, { finalStatus: 'MAX_ITERATIONS' },
  ]), 0, '3/5 verified stays exit 0');
  assert.strictEqual(runner.benchmarkExitCode([{ finalStatus: 'MAX_ITERATIONS' }]), 0,
    'zero verified without a crash keeps exit 0 (documented)');
});

test('P1-2: benchmark --case with no Docker exits nonzero and notes report path', async (t) => {
  const tmp = await makeTmp(t);
  const res = await runCli(['benchmark', '--case', 'DEV-01'], {
    cwd: tmp,
    env: cleanEnv({ PATH: '/nonexistent', DEVFIX_ROLLBACK_DIR: path.join(tmp, 'rollbacks') }),
  });
  assert.notStrictEqual(res.code, 0, `benchmark crash must exit nonzero, got 0:\n${res.stdout}`);
  assert.match(res.stdout, /artifacts[/\\]benchmark[/\\][^\s]+\.json/, 'report path must be noted in output');
});

// ---------- P1-3 mount + user validation ----------
test('P1-3: mount validation refuses system/home/sensitive paths, allows project + tmp staging', async (t) => {
  const home = os.homedir();
  const refused = [
    '/', '/etc', '/home', home, path.dirname(home),
    path.join(home, '.ssh'), path.join(home, '.aws'), path.join(home, '.gnupg'),
    path.join(home, '.kube'), path.join(home, '.config', 'gcloud'),
    path.join(home, '.ssh', 'subdir'),
    '/var/run/docker.sock', '/run/docker.sock', '/tmp/anywhere/docker.sock',
  ];
  for (const p of refused) {
    const sb = new DockerSandbox({ hostMountPath: p });
    await assert.rejects(() => sb._validateHostMountPath(), /refus|prohibit|cannot|not allowed|sensitive|socket|home|root/i,
      `mount ${p} must be refused`);
  }
  const tmpStage = await makeTmp(t, 'devfix-stage-');
  assert.ok(await new DockerSandbox({ hostMountPath: tmpStage })._validateHostMountPath());
  const homeTmp = await fs.mkdtemp(path.join(home, '.devfix-r2-test-'));
  t.after(async () => { await fs.rm(homeTmp, { recursive: true, force: true }); });
  const project = path.join(homeTmp, 'projects', 'x');
  await fs.mkdir(project, { recursive: true });
  assert.ok(await new DockerSandbox({ hostMountPath: project })._validateHostMountPath(),
    'normal project under $HOME must be allowed');
});

test('P1-3: sandbox user must be non-root', () => {
  for (const user of ['0', '0:0', 'root', 'root:root', 0, '0:1000']) {
    assert.throws(() => new DockerSandbox({ user }), /non-root|root/i, `user ${user} must be rejected`);
  }
  assert.strictEqual(new DockerSandbox({ user: '1000:1000' }).user, '1000:1000');
  assert.strictEqual(new DockerSandbox({ user: '1000' }).user, '1000');
});

// ---------- P1-4 redactor + diff ----------
test('P1-4: redactor scrubs Stripe/JWT/GitLab/Slack-webhook/query/JSON/mid-line/Authorization canaries', () => {
  const cases = [
    `stripe sk_live_${CANARY} end`,
    `restricted rk_live_${CANARY} end`,
    `jwt eyJ${CANARY}.eyJ${CANARY}.sig${CANARY} end`,
    `gitlab glpat-${CANARY} end`,
    `hook https://hooks.slack.com/services/T${CANARY}/B${CANARY}/${CANARY} end`,
    `url https://api.example.com/v1?api_key=${CANARY}&page=2 end`,
    `url https://api.example.com/v1?page=2&token=${CANARY} end`,
    `json {"password": "${CANARY}", "user": "bob"}`,
    `json {"apiKey": "${CANARY}"}`,
    `const x = 1; API_KEY=${CANARY}; doThing();`,
    `Authorization: ${CANARY}`,
    `authorization: Bearer ${CANARY}`,
    `headers = { Authorization: '${CANARY}' }`,
  ];
  for (const input of cases) {
    const out = redactString(input);
    assert.ok(!out.includes(CANARY), `canary leaked for: ${input.split(' ')[0]} -> ${out}`);
  }
  // No over-redaction of normal code / placeholders.
  const normal = 'const total = price * count;\nconst apiKey = process.env.API_KEY;\nconst tokenCount = tokens.length;';
  assert.strictEqual(redactString(normal), normal);
});

test('P1-4: formatDiff redacts config.js secrets, .env stays key-names-only', async (t) => {
  const tmp = await makeTmp(t);
  const project = path.join(tmp, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'index.js'), 'console.log(1);\n');
  const staging = new StagingWorkspace({ projectPath: project, rollbackRootDir: path.join(tmp, 'rollbacks') });
  const info = await staging.init();
  await fs.writeFile(path.join(info.stagingPath, 'config.js'),
    `module.exports = { apiKey: "sk_live_${CANARY}", region: "eu" };\n`);
  await fs.writeFile(path.join(info.stagingPath, '.env'), `MY_SECRET=${CANARY}\n`);
  const diff = await staging.computeDiff();
  const formatted = StagingWorkspace.formatDiff(diff);
  assert.ok(!formatted.includes(CANARY), `diff leaked canary:\n${formatted}`);
  assert.match(formatted, /MY_SECRET/);
  assert.match(formatted, /region/);
  await staging.cleanup();
});

// ---------- P2-5 .env create races ----------
async function stageWithEnv(t, extraFiles = {}) {
  const tmp = await makeTmp(t);
  const project = path.join(tmp, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'index.js'), 'console.log("broken");\n');
  const staging = new StagingWorkspace({ projectPath: project, rollbackRootDir: path.join(tmp, 'rollbacks') });
  const info = await staging.init();
  await fs.writeFile(path.join(info.stagingPath, '.env'), `NEW_KEY=${CANARY}\n`);
  await fs.writeFile(path.join(info.stagingPath, 'index.js'), 'console.log("fixed");\n');
  for (const [name, content] of Object.entries(extraFiles)) {
    await fs.writeFile(path.join(info.stagingPath, name), content);
  }
  t.after(async () => { await staging.cleanup().catch(() => {}); });
  return { tmp, project, staging, info };
}

test('P2-5: concurrent .env appearing during apply is never overwritten (link/O_EXCL path)', async (t) => {
  const { project, staging } = await stageWithEnv(t);
  const concurrent = 'CONCURRENT=keep-me\n';
  const origRename = fs.rename;
  const origLink = fs.link;
  const plant = async () => {
    await fs.writeFile(path.join(project, '.env'), concurrent).catch(() => {});
  };
  fs.rename = async (...a) => { if (String(a[1]).endsWith('/.env')) await plant(); return origRename(...a); };
  if (origLink) fs.link = async (...a) => { if (String(a[1]).endsWith('/.env')) await plant(); return origLink(...a); };
  let res;
  try {
    res = await staging.applyChanges({ approved: true, allowEnvCreate: true });
  } finally {
    fs.rename = origRename;
    if (origLink) fs.link = origLink;
  }
  assert.strictEqual(await fs.readFile(path.join(project, '.env'), 'utf8'), concurrent,
    'concurrent .env must survive apply untouched');
  assert.ok((res.skippedSensitive || []).some((s) => s.path === '.env'),
    'skipped concurrent .env must be reported');
  // Code path: tmp created exclusively with mode 0600, final create via link().
  const src = await fs.readFile(path.resolve('src/workspace/Staging.js'), 'utf8');
  assert.match(src, /'wx'/, 'tmp .env must be created with wx');
  assert.match(src, /\.link\(/, 'final .env create must use link() so EEXIST cannot overwrite');
});

test('P2-5: partial-failure rollback does not delete a concurrent .env that was never written', async (t) => {
  const { project, staging } = await stageWithEnv(t);
  const concurrent = 'CONCURRENT=keep-me\n';
  const origRename = fs.rename;
  fs.rename = async (...a) => {
    if (String(a[1]).endsWith('/index.js')) {
      await fs.writeFile(path.join(project, '.env'), concurrent);
      throw new Error('simulated write failure');
    }
    return origRename(...a);
  };
  try {
    await assert.rejects(() => staging.applyChanges({ approved: true, allowEnvCreate: true }),
      /simulated write failure/);
  } finally {
    fs.rename = origRename;
  }
  assert.strictEqual(await fs.readFile(path.join(project, '.env'), 'utf8'), concurrent,
    'rollback must not delete a .env DevFix never wrote');
});

test('P2-5: created .env mode is 0600', async (t) => {
  const { project, staging } = await stageWithEnv(t);
  await staging.applyChanges({ approved: true, allowEnvCreate: true });
  const stat = await fs.stat(path.join(project, '.env'));
  assert.strictEqual(stat.mode & 0o777, 0o600);
});

// ---------- P2-6 modes ----------
test('P2-6: staging dir mode 0700 and telemetry files 0600', async (t) => {
  const tmp = await makeTmp(t);
  const project = path.join(tmp, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'index.js'), 'console.log(1);\n');
  const staging = new StagingWorkspace({ projectPath: project, rollbackRootDir: path.join(tmp, 'rollbacks') });
  const info = await staging.init();
  assert.strictEqual((await fs.stat(info.stagingPath)).mode & 0o777, 0o700);
  await staging.cleanup();

  const logger = new TelemetryLogger({ outDir: path.join(tmp, 'runs') });
  const saved = await logger.save({ finalStatus: 'SUCCESS', iterations: 1 });
  assert.ok(saved.json && saved.md);
  assert.strictEqual((await fs.stat(saved.json)).mode & 0o777, 0o600);
  assert.strictEqual((await fs.stat(saved.md)).mode & 0o777, 0o600);
});

// ---------- P2-7 credential filenames ----------
test('P2-7: credential filenames excluded from staging, .env.example template allowed', async (t) => {
  const sensitive = [
    'firebase-adminsdk-abc123.json', 'token.json', '.envrc', '.kube/config',
    'secrets.yaml', 'secrets.yml', 'secrets.json', 'release.keystore',
    'my-service-account.json', 'gcp-key-prod.json',
  ];
  for (const p of sensitive) {
    assert.strictEqual(isSensitiveWorkspacePath(p), true, `${p} must be sensitive`);
  }
  assert.strictEqual(isSensitiveWorkspacePath('.env.example'), false);
  assert.strictEqual(isSensitiveWorkspacePath('config.json'), false);

  const tmp = await makeTmp(t);
  const project = path.join(tmp, 'project');
  await fs.mkdir(path.join(project, '.kube'), { recursive: true });
  await fs.writeFile(path.join(project, 'index.js'), 'console.log(1);\n');
  await fs.writeFile(path.join(project, '.env.example'), 'KEY=\n');
  for (const p of sensitive) {
    await fs.mkdir(path.dirname(path.join(project, p)), { recursive: true });
    await fs.writeFile(path.join(project, p), CANARY);
  }
  const staging = new StagingWorkspace({ projectPath: project, rollbackRootDir: path.join(tmp, 'rollbacks') });
  const info = await staging.init();
  for (const p of sensitive) {
    await assert.rejects(() => fs.stat(path.join(info.stagingPath, p)), `${p} must not be staged`);
  }
  assert.ok(await fs.stat(path.join(info.stagingPath, '.env.example')));
  await staging.cleanup();
});

// ---------- P2-8 execute_command heuristic ----------
test('P2-8: execute_command blocks reading sensitive files / bare env / socket / shadow variants', async () => {
  const calls = [];
  const sandbox = {
    defaultTimeout: 10000,
    execute: async (cmd) => { calls.push(cmd); return { exit_code: 0, stdout: 'ok', stderr: '', timeout: false }; },
  };
  const exec = createExecuteCommand(sandbox);
  const blocked = [
    'cat .env', 'cat .env.local', 'base64 .env', 'head -n 5 .npmrc',
    'tail id_rsa', 'less secrets.pem', 'cat /app/.env', 'cat ./.env.production',
    'env', 'printenv', 'env | grep KEY', 'printenv API_KEY',
    'cat /run/docker.sock', 'curl --unix-socket /run/docker.sock http://localhost/version',
    'cat /etc//shadow',
  ];
  for (const cmd of blocked) {
    const res = await exec({ command: cmd });
    assert.strictEqual(res.success, false, `must block: ${cmd}`);
    assert.match(res.error, /SAFETY_BLOCKED/);
  }
  const allowed = ['npm test', 'cat package.json', 'echo $HOME', 'env NODE_ENV=test npm test', 'ls -la', 'node index.js'];
  for (const cmd of allowed) {
    const res = await exec({ command: cmd });
    assert.strictEqual(res.success, true, `must allow: ${cmd} (got ${res.error || res.responseStr})`);
  }
  assert.deepStrictEqual(calls, allowed, 'blocked commands must never reach the sandbox');
});

// ---------- P2-9 internal symlink to sensitive file ----------
test('P2-9: internal symlink to sensitive file is blocked from staging; normal symlink copied', async (t) => {
  const tmp = await makeTmp(t);
  const project = path.join(tmp, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'index.js'), 'console.log(1);\n');
  await fs.writeFile(path.join(project, '.env'), `SECRET=${CANARY}\n`);
  await fs.symlink('.env', path.join(project, 'innocent.txt'));
  await fs.symlink('index.js', path.join(project, 'alias.js'));
  const staging = new StagingWorkspace({ projectPath: project, rollbackRootDir: path.join(tmp, 'rollbacks') });
  const info = await staging.init();
  await assert.rejects(() => fs.lstat(path.join(info.stagingPath, 'innocent.txt')),
    'symlink to .env must not be staged');
  assert.ok(info.blockedSymlinks.includes('innocent.txt'), 'blocked symlink must be recorded');
  assert.ok((await fs.lstat(path.join(info.stagingPath, 'alias.js'))).isSymbolicLink());
  await staging.cleanup();
});

// ---------- P2-10 friendly Docker/key preflight ----------
test('P2-10: fix with no Docker and no API key gives easy guidance, exit 4, no stack', async (t) => {
  const tmp = await makeTmp(t);
  const project = path.join(tmp, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'x' }));
  await fs.writeFile(path.join(project, 'index.js'), 'console.log(1);\n');
  const env = cleanEnv({ PATH: '/nonexistent', DEVFIX_ROLLBACK_DIR: path.join(tmp, 'rollbacks') });
  const res = await runCli(['fix', project, '--verify', 'node index.js', '--json'], { cwd: tmp, env });
  assert.strictEqual(res.code, 4, `expected exit 4, got ${res.code}: ${res.stdout} ${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.strictEqual(parsed.success, false);
  assert.match(parsed.error, /Docker/);
  assert.match(parsed.error, /install|start/i);
  assert.match(parsed.error, /doctor/);
  assert.match(parsed.error, /API key/i, 'missing API key must also be mentioned');
  assert.doesNotMatch(res.stdout + res.stderr, /at Object\.|node:internal/);
});

test('P2-10: demo with no Docker and no API key gives easy guidance, exit 4', async (t) => {
  const tmp = await makeTmp(t);
  const env = cleanEnv({ PATH: '/nonexistent', DEVFIX_ROLLBACK_DIR: path.join(tmp, 'rollbacks') });
  const res = await runCli(['demo', 'DEV-01'], { cwd: tmp, env });
  assert.strictEqual(res.code, 4, `expected exit 4, got ${res.code}: ${res.stdout} ${res.stderr}`);
  assert.match(res.stdout + res.stderr, /Docker/);
  assert.match(res.stdout + res.stderr, /install|start/i);
  assert.match(res.stdout + res.stderr, /API key/i);
  assert.doesNotMatch(res.stdout + res.stderr, /at Object\.|node:internal/);
});

// ---------- trivial: .env consent prompt only when apply could create it ----------
test('UX: .env consent prompt is skipped when original already has .env (apply would skip)', async () => {
  const src = await fs.readFile(path.resolve('src/cli/index.js'), 'utf8');
  assert.match(src, /existsSync\(path\.join\(absPath, '\.env'\)\)/,
    'consent prompt must check for an existing original .env first');
});

// ---------- CI fix: test stub must not ship in npm package ----------
test('CI-1: package.json excludes testStub from published files and CLI loads it dynamically', async () => {
  const pkg = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8'));
  assert(pkg.files.includes('!src/cli/testStub.js'),
    'published package must exclude the test-only stub');
  const cli = await fs.readFile(path.resolve('src/cli/index.js'), 'utf8');
  assert(!/^import .*testStub/m.test(cli),
    'CLI must not statically import testStub (absent in production install)');
  assert(cli.includes("await import('./testStub.js')"),
    'CLI must dynamically import testStub only for --test-stub');
});
