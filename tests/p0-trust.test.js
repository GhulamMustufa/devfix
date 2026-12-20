import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { StagingWorkspace } from '../src/workspace/Staging.js';

async function makeProject(t, files = {}) {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'devfix-p0-test-'));
  const projectDir = path.join(tmpRoot, 'project');
  const rollbackDir = path.join(tmpRoot, 'rollbacks');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'index.js'), 'console.log("broken");\n', 'utf8');
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(projectDir, name)), { recursive: true });
    await fs.writeFile(path.join(projectDir, name), content, 'utf8');
  }
  t.after(async () => { await fs.rm(tmpRoot, { recursive: true, force: true }); });
  return { tmpRoot, projectDir, rollbackDir };
}

async function stage(projectDir, rollbackDir) {
  const staging = new StagingWorkspace({ projectPath: projectDir, rollbackRootDir: rollbackDir });
  const info = await staging.init();
  return { staging, info };
}

test('P0-1: fix flow shows staging diff before approval prompt and --diff/--allow-env-create are wired', async () => {
  const src = await fs.readFile(path.resolve('src/cli/index.js'), 'utf8');
  const fixStart = src.indexOf(".command('fix <project>')");
  const fixEnd = src.indexOf(".command('rollback", fixStart);
  const fixSrc = src.slice(fixStart, fixEnd);
  const diffPrint = fixSrc.indexOf('STAGING DIFF');
  const prompt = fixSrc.indexOf('Apply these verified changes');
  assert(diffPrint !== -1, 'STAGING DIFF print missing');
  assert(prompt !== -1, 'approval prompt missing');
  assert(diffPrint < prompt, 'diff must be printed BEFORE the approval prompt');
  assert(fixSrc.includes('options.diff'), '--diff flag must be used, not just defined');
  assert(fixSrc.includes('--allow-env-create'), '--allow-env-create flag must exist');
  assert(fixSrc.includes('allowEnvCreate'), 'allowEnvCreate must reach applyChanges');
});

test('P0-2: new .env is NOT applied without explicit allowEnvCreate, other files still apply', async (t) => {
  const { projectDir, rollbackDir } = await makeProject(t);
  const { staging, info } = await stage(projectDir, rollbackDir);
  await fs.writeFile(path.join(info.stagingPath, '.env'), 'DATABASE_URL=postgres://localhost/app\n', 'utf8');
  await fs.writeFile(path.join(info.stagingPath, 'index.js'), 'console.log("fixed");\n', 'utf8');

  const res = await staging.applyChanges({ approved: true });
  assert.strictEqual(res.applied, true);
  await assert.rejects(() => fs.stat(path.join(projectDir, '.env')), '.env must not be created without explicit consent');
  assert.strictEqual(await fs.readFile(path.join(projectDir, 'index.js'), 'utf8'), 'console.log("fixed");\n');
  assert(
    (res.skippedSensitive || []).some((s) => s.path === '.env'),
    'skipped .env must be reported, not silently dropped or thrown'
  );
  await staging.cleanup();
});

test('P0-2: new .env applies with allowEnvCreate, mode 0600, diff redacts values, rollback removes it', async (t) => {
  const { projectDir, rollbackDir } = await makeProject(t);
  const { staging, info } = await stage(projectDir, rollbackDir);
  await fs.writeFile(path.join(info.stagingPath, '.env'), 'DATABASE_URL=postgres://secret-host/app\nAPI_KEY=super-secret-value\n', 'utf8');

  const diff = await staging.computeDiff();
  const patchText = diff.patches.join('\n');
  assert(!patchText.includes('super-secret-value'), 'diff must never print .env values');
  assert(!patchText.includes('secret-host'), 'diff must never print .env values');
  assert(patchText.includes('DATABASE_URL'), 'diff should show .env key names so user knows what is created');

  const res = await staging.applyChanges({ approved: true, allowEnvCreate: true });
  assert.strictEqual(res.applied, true);
  const envStat = await fs.stat(path.join(projectDir, '.env'));
  assert.strictEqual(envStat.mode & 0o777, 0o600, 'created .env must be owner-only');
  assert((await fs.readFile(path.join(projectDir, '.env'), 'utf8')).includes('DATABASE_URL='));

  await StagingWorkspace.rollback(res.rollbackId, { rollbackRootDir: rollbackDir });
  await assert.rejects(() => fs.stat(path.join(projectDir, '.env')), 'rollback must remove created .env');
  await staging.cleanup();
});

test('P0-2: existing .env is never overwritten, even with allowEnvCreate', async (t) => {
  const { projectDir, rollbackDir } = await makeProject(t, { '.env': 'ORIGINAL=keep-me\n' });
  const { staging, info } = await stage(projectDir, rollbackDir);
  await fs.writeFile(path.join(info.stagingPath, '.env'), 'REPLACED=nope\n', 'utf8');
  await fs.writeFile(path.join(info.stagingPath, 'index.js'), 'console.log("fixed");\n', 'utf8');

  const res = await staging.applyChanges({ approved: true, allowEnvCreate: true });
  assert.strictEqual(await fs.readFile(path.join(projectDir, '.env'), 'utf8'), 'ORIGINAL=keep-me\n');
  assert((res.skippedSensitive || []).some((s) => s.path === '.env'));
  await staging.cleanup();
});

test('P0-2: original .env symlink is never followed or replaced', async (t) => {
  const { tmpRoot, projectDir, rollbackDir } = await makeProject(t);
  const outside = path.join(tmpRoot, 'outside.env');
  await fs.writeFile(outside, 'OUTSIDE=keep\n', 'utf8');
  await fs.symlink(outside, path.join(projectDir, '.env'));
  const { staging, info } = await stage(projectDir, rollbackDir);
  await fs.writeFile(path.join(info.stagingPath, '.env'), 'NEW=nope\n', 'utf8');

  const res = await staging.applyChanges({ approved: true, allowEnvCreate: true });
  assert.strictEqual(await fs.readFile(outside, 'utf8'), 'OUTSIDE=keep\n');
  const linkStat = await fs.lstat(path.join(projectDir, '.env'));
  assert(linkStat.isSymbolicLink(), 'original .env symlink must stay a symlink');
  assert((res.skippedSensitive || []).some((s) => s.path === '.env'));
  await staging.cleanup();
});

test('P0-2: .env.local stays blocked and is skipped with a report, not a throw', async (t) => {
  const { projectDir, rollbackDir } = await makeProject(t);
  const { staging, info } = await stage(projectDir, rollbackDir);
  await fs.writeFile(path.join(info.stagingPath, '.env.local'), 'X=1\n', 'utf8');
  await fs.writeFile(path.join(info.stagingPath, 'index.js'), 'console.log("fixed");\n', 'utf8');

  const res = await staging.applyChanges({ approved: true, allowEnvCreate: true });
  assert.strictEqual(res.applied, true);
  await assert.rejects(() => fs.stat(path.join(projectDir, '.env.local')));
  assert.strictEqual(await fs.readFile(path.join(projectDir, 'index.js'), 'utf8'), 'console.log("fixed");\n');
  assert((res.skippedSensitive || []).some((s) => s.path === '.env.local'));
  await staging.cleanup();
});

test('P0-2: staging .env symlink is never applied', async (t) => {
  const { projectDir, rollbackDir } = await makeProject(t);
  const { staging, info } = await stage(projectDir, rollbackDir);
  await fs.symlink('index.js', path.join(info.stagingPath, '.env'));

  const res = await staging.applyChanges({ approved: true, allowEnvCreate: true });
  await assert.rejects(() => fs.lstat(path.join(projectDir, '.env')), 'symlinked staging .env must not be created in project');
  assert((res.skippedSensitive || []).some((s) => s.path === '.env'));
  await staging.cleanup();
});
