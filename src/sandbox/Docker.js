import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';

const execFileAsync = promisify(execFile);

const activeSandboxes = new Set();
const SAFE_CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

function cleanupAll() {
  for (const name of activeSandboxes) {
    if (!SAFE_CONTAINER_NAME.test(name)) continue;
    try {
      execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    } catch {
      // ignore cleanup errors
    }
  }
}

process.on('exit', cleanupAll);

function validateSandboxUser(user) {
  const raw = String(user).trim();
  const [uid, gid] = raw.split(':');
  if (uid === '0' || uid.toLowerCase() === 'root' || (gid !== undefined && (gid === '0' || gid.toLowerCase() === 'root'))) {
    throw new Error(`Sandbox user must be non-root (got '${raw}').`);
  }
  return raw;
}

function isInsideOrEqual(parent, target) {
  const rel = path.relative(parent, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveDefaultUser() {
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    return `${process.getuid()}:${process.getgid()}`;
  }
  return '1000:1000';
}

class DockerSandbox {
  constructor(options = {}) {
    const rawName = options.name || `devfix-sandbox-${randomBytes(4).toString('hex')}`;
    if (!SAFE_CONTAINER_NAME.test(rawName)) {
      throw new Error(`Invalid sandbox container name: ${rawName}`);
    }
    this.name = rawName;
    this.image = options.image || 'node:20-alpine';
    this.memory = options.memory || '512m';
    this.memorySwap = options.memorySwap || this.memory;
    this.cpus = options.cpus || '1.0';
    this.pidsLimit = options.pidsLimit || 100;
    this.workdir = options.workdir || '/app';
    this.defaultTimeout = options.defaultTimeout || 10000;
    this.hostMountPath = options.hostMountPath || null;
    this.allowNetwork = Boolean(options.allowNetwork);
    this.user = validateSandboxUser(options.user ?? resolveDefaultUser());
  }

  async _validateHostMountPath() {
    if (!this.hostMountPath) return null;

    const absPath = path.resolve(this.hostMountPath);
    const home = path.resolve(os.homedir());
    // Sensitive subtrees under $HOME are refused even if they do not exist
    // yet, so the check cannot be dodged by a not-yet-created path.
    const sensitiveSubtrees = ['.ssh', '.aws', '.gnupg', '.kube', path.join('.config', 'gcloud')]
      .map((rel) => path.join(home, rel));

    const refuse = (candidate) => {
      if (path.basename(candidate) === 'docker.sock' || candidate.includes('docker.sock')) {
        throw new Error('Mounting the Docker socket is prohibited.');
      }
      if (candidate === '/') {
        throw new Error('Cannot mount root directory /');
      }
      if (candidate === '/etc' || candidate === '/home') {
        throw new Error(`Refusing to mount sensitive system directory ${candidate}`);
      }
      // $HOME itself, or any parent of $HOME (mounting it would expose home wholesale).
      if (isInsideOrEqual(candidate, home)) {
        throw new Error('Cannot mount user home directory wholesale');
      }
      for (const sensitive of sensitiveSubtrees) {
        if (isInsideOrEqual(sensitive, candidate)) {
          throw new Error(`Refusing to mount sensitive directory ${candidate}`);
        }
      }
    };

    // Lexical check first (covers nonexistent sensitive paths), then the
    // realpath check (covers symlinks pointing at sensitive targets).
    refuse(absPath);

    const stat = await fs.promises.stat(absPath);
    if (!stat.isDirectory()) {
      throw new Error(`Host mount path ${absPath} is not a directory.`);
    }

    const realPath = await fs.promises.realpath(absPath);
    let realHome = home;
    try { realHome = await fs.promises.realpath(home); } catch { /* keep lexical */ }
    if (realHome !== home) {
      // Re-check sensitive subtrees against the real home location.
      for (const rel of ['.ssh', '.aws', '.gnupg', '.kube', path.join('.config', 'gcloud')]) {
        if (isInsideOrEqual(path.join(realHome, rel), realPath)) {
          throw new Error(`Refusing to mount sensitive directory ${realPath}`);
        }
      }
      if (isInsideOrEqual(realPath, realHome)) {
        throw new Error('Cannot mount user home directory wholesale');
      }
    }
    refuse(realPath);
    return realPath;
  }

  buildRunArgs(realMountPath = null) {
    const args = [
      'run', '-d',
      '--name', this.name,
      '--user', this.user,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges=true',
      `--memory=${this.memory}`,
      `--memory-swap=${this.memorySwap}`,
      `--cpus=${this.cpus}`,
      `--pids-limit=${this.pidsLimit}`,
      '-e', 'HOME=/tmp',
      '-e', 'npm_config_cache=/tmp/.npm',
    ];

    if (!this.allowNetwork) {
      args.push('--network=none');
    }

    if (realMountPath) {
      args.push('-v', `${realMountPath}:${this.workdir}`);
    }

    args.push('-w', this.workdir, this.image, 'sleep', '360000');
    return args;
  }

  async start() {
    activeSandboxes.add(this.name);
    try {
      await execFileAsync('docker', ['rm', '-f', this.name]);
    } catch {
      // ignore if container does not exist
    }

    if (!this.hostMountPath) {
      this._isEphemeral = true;
      this.hostMountPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'devfix-sandbox-'));
    }

    const realMountPath = await this._validateHostMountPath();
    const args = this.buildRunArgs(realMountPath);
    await execFileAsync('docker', args);
  }

  async stop() {
    activeSandboxes.delete(this.name);
    try {
      await execFileAsync('docker', ['rm', '-f', this.name]);
    } catch {
      // ignore cleanup errors
    }
    if (this._isEphemeral && this.hostMountPath) {
      try {
        await fs.promises.rm(this.hostMountPath, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }

  async execute(command, timeoutMs = this.defaultTimeout) {
    return this._runExec(['sh', '-c', command], timeoutMs);
  }

  async executeArgs(script, scriptArgs = [], timeoutMs = this.defaultTimeout) {
    return this._runExec(['sh', '-c', script, '_', ...scriptArgs], timeoutMs);
  }

  async _runExec(cmdParts, timeoutMs) {
    const start = Date.now();
    try {
      const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
      const args = [
        'exec', this.name,
        'timeout', '-k', '2', String(timeoutSec),
        ...cmdParts,
      ];

      const { stdout, stderr } = await execFileAsync('docker', args, {
        timeout: timeoutMs + 3000,
        maxBuffer: 5 * 1024 * 1024,
      });
      return {
        exit_code: 0,
        stdout,
        stderr,
        timeout: false,
        duration_ms: Date.now() - start,
      };
    } catch (err) {
      const isTimeout =
        err.code === 124 ||
        err.code === 137 ||
        err.code === 143 ||
        (err.killed && err.signal === 'SIGTERM');
      return {
        exit_code: err.code || (isTimeout ? 124 : 1),
        stdout: err.stdout || '',
        stderr: err.stderr || err.message,
        timeout: isTimeout,
        duration_ms: Date.now() - start,
      };
    }
  }

  // Used to populate initial state (e.g. benchmark/test setup inside container)
  async executeHostCommand(command, options = {}) {
    const args = ['exec'];
    if (options.asRoot) {
      args.push('-u', '0');
    }
    args.push(this.name, 'sh', '-c', command);
    return execFileAsync('docker', args);
  }

  // Execute a command in the background (detached)
  async executeDetached(command) {
    const args = ['exec', '-d', this.name, 'sh', '-c', command];
    return execFileAsync('docker', args);
  }
}

export { DockerSandbox, cleanupAll };
