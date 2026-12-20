# Roadmap & Future Scope

DevFix started as a hackathon project. Hackathon-era results are kept in the labelled historical archive; the latest artifact-backed run in this repo passed 3 of 5 cases (DEV-01–DEV-05, DeepSeek). We are now evolving it into a reliable developer tool, Node.js/Next.js first.

## Current Capabilities
- **Detection:** Node.js (npm, yarn, pnpm, bun, corepack), TypeScript, and Python (pip, uv, poetry, pipenv, conda) signals. Detection is wider than what the sandbox images can run — check the honest limits in the README.
- **Secure Sandboxing:** Automatic Docker containment with non-root permissions and dropped capabilities.
- **Autonomous Recovery:** Capable of diagnosing stack traces, patching files, and managing dependencies.
- **Deterministic Verification:** Verifies success using real test suites (`npm test`, `pytest`) and multi-check pipelines.
- **Rollback:** Pre-apply snapshots with `devfix rollback`.

## Coming Soon

We are actively developing the following features. (Want to help? Check out our [Contributing](/contributing) guide!)

- [ ] Support for **Rust**, **Go**, and **Java** environments.
- [ ] **VS Code Extension:** Seamlessly trigger DevFix directly from your editor when a terminal command fails.
- [ ] **Cloud Sandboxing:** Run fixes on remote ephemeral cloud instances instead of local Docker.
- [ ] **Interactive TUI Mode:** A rich terminal dashboard for live inspection during long-running repairs.
