<div align="center">
  <img src="https://raw.githubusercontent.com/GhulamMustufa/devfix/main/docs/public/ascii-banner.png" alt="DevFix Terminal Banner" width="450" />
  <p><strong>Cloned a repo and it won't run? DevFix finds why, patches it in a safe sandbox, and proves the fix with your own test command — you approve the diff before anything changes.</strong></p>
  
  <p>
    <a href="https://www.npmjs.com/package/devfix"><img src="https://img.shields.io/npm/v/devfix?style=flat-square&color=blue" alt="npm version" /></a>
    <a href="https://devfix.ghulam-mustafa.com"><img src="https://img.shields.io/badge/docs-devfix.ghulam--mustafa.com-blue?style=flat-square" alt="Documentation" /></a>
    <a href="https://github.com/GhulamMustufa/devfix/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen?style=flat-square" alt="Node Version" />
  </p>
</div>

---

## 🚨 The Problem: "It Works on My Machine"

Every developer knows the pain: you clone a project, run `npm test` or `pytest`, and it crashes immediately. Missing `.env` variables, wrong Node or Python versions, broken lockfiles, or missing build tools steal hours of your day.

Traditional AI chatbots don't solve this because they only **guess from text**. You're stuck copying and pasting stack traces back and forth in an endless loop.

**DevFix helps you repair it safely.**

Best fit today: **Node.js / Next.js projects first, Python also supported** — for example a freelancer or agency taking over a client repo that will not run. You point DevFix at the broken folder and give it your test command (like `npm test` or `pytest`). It copies the project to a staging folder, investigates inside a Docker sandbox, patches files there, and **only claims success when your test command passes**. Then it shows you the diff. Nothing is written back until you approve.

Honest limits: `devfix fix` needs **Docker running** and **your own LLM API key** (or local Ollama). Start read-only with `devfix inspect .` and `devfix doctor` — those need neither. Windows is not yet tested.

---

## 🏗️ System Flow & Architecture

DevFix operates in a safe, predictable loop. Your actual project files are **not modified during diagnosis** — repairs happen in a staging copy, and write-back needs your approval.

```mermaid
flowchart TD
    Start([Broken Project]) --> FixCmd["devfix fix . --verify 'npm test'"]
    
    subgraph Step1["1. Deep Environment Detection"]
        FixCmd --> Detect["Inspects package.json, lockfiles, Python configs, and monorepos (read-only)"]
    end

    subgraph Step2["2. Non-Destructive Staging"]
        Detect --> Stage["Copies project to temporary staging folder<br/>(Secret keys, .env, and .git are never exposed)"]
    end

    subgraph Step3["3. Hardened Docker Sandbox"]
        Stage --> Container["Spins up isolated container<br/>• Non-root user (1000:1000)<br/>• No network access by default<br/>• Strict memory & CPU limits"]
    end

    subgraph Step4["4. Autonomous Agent Loop"]
        Container --> Agent["AI Agent investigates crash<br/>• Reads files<br/>• Executes test commands<br/>• Applies targeted file patches"]
        Agent --> Verify{"Verification Command Passes?"}
        Verify -- "No (Fail)" --> Agent
    end

    subgraph Step5["5. Developer Review & Safety"]
        Verify -- "Yes (Success)" --> Diff["Computes Unified Diff<br/>(Shows you line-by-line what changed)"]
        Diff --> UserChoice{"Approve changes? [y/N]"}
        UserChoice -- "Rejected / Dry-Run" --> Untouched["Your project stays completely untouched"]
        UserChoice -- "Approved" --> Snapshot["Saves automatic Rollback Snapshot"]
        Snapshot --> Apply["Writes changes back to your project cleanly"]
    end
```

---

## ✨ Why DevFix is Different

1. **Objective Proof, Not AI Hallucinations:** Most AI tools guess. DevFix runs your real test command (`npm test`, `pytest`, `npm run build`). It only claims success when your tests genuinely pass with an exit code of `0`.
2. **Non-Destructive by Design:** Repairs run in a disposable staging copy. The diff is shown **before** the approval prompt, and your original code is not modified until you type `y`. Creating a new `.env` needs separate consent (`--allow-env-create` or an extra prompt) — an existing `.env` is never overwritten.
3. **One-Command Rollback:** A snapshot is saved before write-back. Run `devfix rollback` to undo the files DevFix changed.
4. **Hardened Docker Security:** Sandboxes run with zero root permissions, dropped system capabilities (`--cap-drop=ALL`), and disabled network (`--network=none` by default) to keep your machine safe.
5. **Secret Handling:** `.env` / `.env.*` (except templates like `.env.example`), `.git`, `.ssh`, `.aws`, private keys (`.pem`/`.key`/`.p12`/`.pfx`), `.npmrc`/`.netrc`, and credential JSON files are excluded from staging and blocked from the agent's file tools. Known token formats are redacted from prompts and logs. This reduces risk; it is not a guarantee — review the diff before approving.
6. **Multi-Model Support:** Works out-of-the-box with **Google Gemini**, **DeepSeek**, **OpenAI**, **Groq**, or **free offline models** using **Ollama** on your Mac/Linux machine.

---

## 🚀 Quick Start

### 1. Installation

For the latest code, install from GitHub (this repo is version 1.1.0):

```bash
git clone https://github.com/GhulamMustufa/devfix.git
cd devfix
npm install
npm link   # makes the `devfix` command available
```

> **npm note:** the npm package may lag this repo. The last version verified in this repo's own reports was `1.0.2` (2026-11-12); `1.1.0` in this repo has not been published to npm yet. So `npm install -g devfix` / `npx devfix` may give you the older version until the next publish. Check `devfix --version` after installing.

Check that your system has Node.js and Docker ready:

```bash
devfix doctor
```

### 2. Configure Your AI Provider

Choose any AI provider and set your credentials in your `.env` file or export them in your terminal:

```bash
# Option A: DeepSeek (Fast & recommended)
export LLM_PROVIDER="deepseek"
export LLM_API_KEY="sk-..."

# Option B: Google Gemini
export LLM_PROVIDER="gemini"
export GEMINI_API_KEY="AIzaSy..."

# Option C: OpenAI
export LLM_PROVIDER="openai"
export LLM_MODEL="gpt-4o-mini"
export LLM_API_KEY="sk-..."

# Option D: 100% Free & Offline via Local Ollama (No API Key Required!)
export LLM_PROVIDER="ollama"
export LLM_MODEL="llama3.2"
```

---

## 🛠️ Everyday Commands

### 1. Fix a Broken Project (`devfix fix`)
Point DevFix at any broken project and tell it how to test for success:

```bash
# Standard fix: test with npm
devfix fix ./my-app --verify "npm test"

# Python project: test with pytest
devfix fix ./my-service --verify "pytest"

# Multi-step check: both build and tests must succeed
devfix fix ./my-app --verify "npm run build" --verify "npm test"

# Safe Preview: diagnose and show the diff without touching any files
devfix fix ./my-app --verify "npm test" --dry-run

# Allow downloading new packages from npm / PyPI
devfix fix ./my-app --verify "npm test" --allow-network
```

### 2. Inspect a Project Without Running Code (`devfix inspect`)
Quickly check package managers, runtime versions, and lockfile conflicts in read-only mode:

```bash
devfix inspect .
```

### 3. Review Diffs & History
```bash
# See past repairs and snapshot IDs
devfix history

# Inspect what files were modified in the last repair
devfix diff
```

### 4. Undo a Repair (`devfix rollback`)
Restore your project files to the exact state before DevFix touched them:

```bash
# Undo the latest repair
devfix rollback

# List all saved snapshots
devfix rollback --list

# Restore a specific snapshot
devfix rollback devfix-rollback-a1b2c3d4
```

---

## 🎯 Benchmark & Demo Cases

DevFix includes 10 reproducible benchmark scenarios (`DEV-01` to `DEV-10`) representing common real-world development failures:

| Case ID | Scenario | What Broke | How DevFix Solves It |
|---|---|---|---|
| **DEV-01** | Missing OS Library | Build fails: missing system compiler tool | Installs missing package in container |
| **DEV-02** | Missing Configuration | Crash: `Missing DATABASE_URL` | Scaffolds a new `.env` in staging; writing it to your project needs your explicit consent |
| **DEV-03** | Port Conflict | Crash: `EADDRINUSE :::8080` | Changes the app port or deals with the process already using 8080 |
| **DEV-04** | Line Ending Mismatch | Shell script fails: Windows `CRLF` syntax | Strips carriage returns and fixes interpreter |
| **DEV-05** | TypeScript Compiler Error | Build fails: Missing types and compiler config | Installs types and corrects tsconfig |
| **DEV-06** | Missing Dependency | Crash: `Cannot find module 'cors'` | Adds missing dependency to package.json |
| **DEV-07** | Missing Runtime Config | Crash: `API_KEY is missing` (key sits in `.env.test`, app reads `.env`) | Finds the misplaced config and fixes how the app loads it |
| **DEV-08** | Export Typo | Crash: `TypeError: add is not a function` (module exports `Add`, code imports `add`) | Finds and fixes the case-sensitive typo |
| **DEV-09** | Broken Build Pipeline | Bundler error: Missing asset entrypoint | Re-links asset references in build script |
| **DEV-10** | Cascading Syntax Errors | Multi-file compiler and syntax crashes | Iteratively patches each error sequentially |

The latest artifact-backed run in this repo (`artifacts/phase-4f/final-summary.json`, DeepSeek `deepseek-chat`) passed **3 of 5 cases (DEV-01–DEV-05)**. DEV-01 and DEV-03 hit the iteration limit in that run. Older hackathon-era numbers are kept only in the labelled historical archive and are not current claims. Your results will vary by model and project — run the benchmark yourself and check the raw logs.

Try running any case as an interactive demo:

```bash
devfix demo DEV-02
```

---

## 🔒 Security First

DevFix is designed from the ground up to protect your workstation:
* **Original Folder Not Mounted Writable:** The container mounts only the staging copy (writable, so it can patch and test). Your original project folder is not mounted into the container.
* **Network Disabled by Default:** Containers run with `--network=none` unless `--allow-network` is provided.
* **Non-Root Execution:** Sandboxes run under unprivileged user `1000:1000` with dropped capabilities (`--cap-drop=ALL`).
* **Sensitive Files Excluded:** `.env` / `.env.*` (except templates), `.git`, `.ssh`, `.aws`, private keys, and credential files are excluded from staging and blocked from the agent's file tools; known token formats are redacted from prompts/logs.

For our full security specifications, visit [Security Documentation](https://devfix.ghulam-mustafa.com/security).

---

## 📚 Documentation

Detailed guides, tutorials, and internal architectural breakdowns are available on our official website:

- 📖 [Official Documentation](https://devfix.ghulam-mustafa.com)
- 🚀 [Quick Start Guide](https://devfix.ghulam-mustafa.com/quickstart)
- ⚙️ [CLI Reference](https://devfix.ghulam-mustafa.com/cli-reference)
- 🏗️ [Architecture Deep Dive](https://devfix.ghulam-mustafa.com/architecture)
- 🛡️ [Security Specifications](https://devfix.ghulam-mustafa.com/security)
- ❓ [Frequently Asked Questions](https://devfix.ghulam-mustafa.com/faq)
- 📊 [Benchmark Results](https://devfix.ghulam-mustafa.com/benchmarks)

---

## 🤝 Contributing

We welcome contributions! Please review [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) before opening a pull request.

```bash
# Clone the repository
git clone https://github.com/GhulamMustufa/devfix.git
cd devfix

# Install dependencies
npm install

# Run unit test suites (Docker/e2e suites are separate: npm run test:docker, npm run test:e2e)
npm run test:unit

# Build documentation
npm run docs:build
```

---

## 📄 License

DevFix is open-source software licensed under the [MIT License](LICENSE).  
Copyright © 2024-present Ghulam Mustafa.
