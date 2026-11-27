# Roadmap & Future Scope

DevFix was originally born as a highly successful hackathon project, achieving an 80% autonomous recovery rate on severely broken environments. We are now evolving it into a production-grade developer tool.

## Current Capabilities
- **Language Agnostic Detection:** Full support for Node.js (npm, yarn, pnpm, bun, corepack), TypeScript, and Python (pip, uv, poetry, pipenv, conda).
- **Secure Sandboxing:** Automatic Docker containment with non-root permissions and dropped capabilities.
- **Autonomous Recovery:** Capable of diagnosing stack traces, patching files, and managing dependencies.
- **Deterministic Verification:** Verifies success using real test suites (`npm test`, `pytest`) and multi-check pipelines.
- **Instant Rollback:** Safe pre-commit snapshots with `devfix rollback`.

## Coming Soon

We are actively developing the following features. (Want to help? Check out our [Contributing](/contributing) guide!)

- [ ] Support for **Rust**, **Go**, and **Java** environments.
- [ ] **VS Code Extension:** Seamlessly trigger DevFix directly from your editor when a terminal command fails.
- [ ] **Cloud Sandboxing:** Run fixes on remote ephemeral cloud instances instead of local Docker.
- [ ] **Interactive TUI Mode:** A rich terminal dashboard for live inspection during long-running repairs.
