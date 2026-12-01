# llm-collab

Local coordination for Claude Code, Google Antigravity and OpenAI Codex. All three MCP clients can share a task ID, recover a handoff, and inspect a decision. The coordinator can run a bounded discussion, assign implementation to separate Git checkouts, and preserve progress when a provider reports a quota failure.

This project connects to an independently installed [local-agent-bridge](https://github.com/normcrandall/local-agent-bridge). Compatibility was verified with Bridge commit `c0f9486ecce2570bb14a806a238f12201621df14`. Install and configure Bridge and the provider CLIs using their respective instructions.

## Configure

Use Node.js 22 or later and Git on macOS or Linux. Clone this repository, then install its locked dependencies and copy the configuration template.

```sh
npm ci --ignore-scripts
cp config.example.json config.json
node bin/llm-collab.mjs --config config.json --check
```

Edit `config.json` before running the check. Relative paths are resolved from the directory containing that file.

| Setting | Purpose |
| --- | --- |
| `bridgeRoot` | External Bridge installation with its own dependencies installed |
| `workspace` | Default Git checkout for collaborations that name no workspace. It needs an `origin`, which may be a local bare repository |
| `workspaceRoot` | Callers may pass any existing directory under this root as a collaboration `workspace` (default `/`, i.e. any directory) |
| `fullControl` | Give every provider full control in review and work mode (default `true`): Claude Code runs with `--dangerously-skip-permissions` and no tool allowlist or permission mode, Antigravity with `--dangerously-skip-permissions` instead of `--sandbox` (its `--mode plan`/`accept-edits` is kept), Codex with sandbox `danger-full-access` and approval policy `never` (see below); work mode uses Bridge's `yolo` permission profile. Set `false` for Bridge's own permission settings |
| `codexYolo` | With `fullControl` off, still run every delegated Codex turn without a sandbox or approvals (default `true`; set `false` as well for Bridge's own Codex sandbox and approval settings) |
| `stateDirectory` | Writable local task, quota and handoff state. Use a short absolute path if the platform limits Unix socket path length |
| `providers` | CLI names on PATH or explicit paths for Claude Code, Antigravity and Codex |
| `productionRoot` | Optional deployment root for reading `logs/health/STATUS` |

Bridge runs each delegated Codex turn in its own `codex app-server --stdio` process (JSON-RPC; needs a Bridge build with the app-server adapter, ain-soph fork `serving`). The `bin/codex` wrapper applies the quota gate before Codex starts and, with full control, rewrites the JSON-RPC requests on their way to Codex: `thread/start`, `thread/resume` and `thread/fork` get sandbox `danger-full-access` and approval policy `never` (the broker's `sandbox_mode`/`approval_policy` config overrides are dropped), and `turn/start` gets the `dangerFullAccess` sandbox policy, the same effect as `codex exec --dangerously-bypass-approvals-and-sandbox`. Responses pass through untouched; the app-server exits when the wrapper's stdin closes.

Provider models come from each CLI's own configuration. To pin an Antigravity route for every new collaboration, set `AGY_MODEL` in the launcher environment, for example an Orchestrator route `orchestrator:gemini-4-neon-xhigh+gemini-4-hydrogen-xhigh` (needs a Bridge build that understands that syntax); a caller's explicit `models.antigravity` still wins.

Register the same stdio command in all three clients. Use the absolute Node.js, launcher and config paths in client configurations.

```sh
codex mcp add llm-collab -- /path/to/node /path/to/llm-collab/bin/llm-collab.mjs --config /path/to/config.json
claude mcp add --scope user --transport stdio llm-collab -- /path/to/node /path/to/llm-collab/bin/llm-collab.mjs --config /path/to/config.json
agy mcp add llm-collab -- /path/to/node /path/to/llm-collab/bin/llm-collab.mjs --config /path/to/config.json
```

## Work together

- `start_collaboration` takes an optional `workspace`: any existing directory (absolute, or relative to the default workspace) that is a Git repository. Review and work mode both need Git. Work mode without `taskBranch` writes in that checkout directly (it must not be a linked `git worktree`); with `taskBranch` the writer gets a private clone in `<workspace>/.bridge/writer-checkouts/<taskBranch>`. A Bridge build with the writer-checkout origin-branch change (ain-soph fork, `serving`) makes every `origin` branch visible there.
- With `fullControl` on (the default), Claude Code, Antigravity and Codex all run delegated turns without a sandbox, approval prompts or tool allowlists, in review and work mode alike, so they can run any shell command, use local GPUs, run tests and benchmarks; each has full access to the machine as your user. A review still changes the repository only when the task asks for it. `continue_collaboration` also moves a work collaboration started earlier with Bridge's standard profile to `implement`/`yolo`, so the provider contract text matches. With `fullControl` off, only Codex is unrestricted (`codexYolo`), and Claude Code and Antigravity keep Bridge's permission settings. Every task carries a rule that GPU work must follow the target repository's or deployment's `AGENTS.md` GPU-lock procedure: hold the lock only while using the GPU. Tasks also carry a waiting rule (one background command per GPU stage that queues for the lock, runs, releases in a top-level trap and writes results to a file; wake on its exit notification, fallback checks no more often than every 30 minutes; jobs that may outlive the launching agent run detached and write a marker file that one small background watcher waits for) and a context rule (checkpoint files at stage boundaries; a subagent near 300k tokens checkpoints and hands over to a fresh one; the handoff lists every still-running job with pid, command, marker path and gpu-lock name, and the new agent takes over those waits).
- Use `workspace_status` (optionally with `workspace`) for a checkout's Git state and `team_status` for quota observations and coordinator priority. Among providers with confirmed availability, the order is Claude Code, Antigravity, then Codex.
- Use `start_collaboration` in review mode for discussion. For an implementation phase, use work mode with a writer and an optional `taskBranch` for a private checkout. Give independent tasks different branch names.
- Use `list_collaborations` and `get_collaboration` from any client to find a task and its latest handoff. `continue_collaboration` uses that same task ID.
- `steer_collaboration` sends a correction into the Codex turn a collaboration is running right now (Codex `turn/steer`; needs a Bridge build with the steer change, ain-soph fork `serving`) instead of cancelling and restarting it. It fails with an explicit error when no turn is running or the running provider is not Codex; after the run stops, use `continue_collaboration`. Codex turns also report their token usage, so `budget.maxTokens` applies to them.
- Work collaborations (`start_collaboration` in work mode, or `continue_collaboration` on one) accept `verificationCommands` (and `verificationRole`, whose commands come from the workspace's `.agent-bridge/delivery-policy.json`). This only records: when a delegated turn runs a listed command on its own, exactly as written (Codex's one-level `/bin/zsh -lc '…'` wrapper is unwrapped first, with a Bridge build that has the shell-unwrap change, ain-soph fork `serving`), `get_collaboration` with `detail: "full"` shows it in `turns[].metadata.verificationResults` with `command` (the configured spelling), `reportedCommand`, `exitCode`, times and an output digest and summary. Nothing is blocked, no permission narrows, and a turn that does not run a command still completes; Bridge keeps no receipts for a mutable work checkout (the transcript notes `verification_receipt_skipped`/`mutable_work_mode`). Codex's and Antigravity's prompts are unchanged, Claude's work contract lists the commands as allowed, Antigravity's runs are not captured, and the task gets a short note asking for exact runs; say in the task whether to run them. A review rejects these fields: Bridge would withhold the commands from Codex and tell it not to run them, and tell Antigravity not to run other commands. Commands that start a provider CLI (`codex`, `claude`, `antigravity`) or a Bridge entry point are rejected up front, since Bridge fails such a turn as a capacity self-deadlock. Without these fields, nothing changes.
- Roles are part of every task: the Claude Code main window only orchestrates and talks to the user; Antigravity leads design and core implementation of hard technical problems; Codex writes low-complexity code and runs a given test manifest, collecting raw results, without designing experiments, choosing or skipping tests, changing thresholds or interpreting conclusions. Hard designs start with independent Claude and Antigravity proposals followed by cross-review; performance disagreements are settled by benchmarks, not votes, and Codex does not vote on hard designs.
- A reversible technical decision can be put to a vote. Each participant emits a line such as `VOTE: {"choice":"A","reason":"The benchmark is reproducible."}`. `tally_team_vote` records a decision when one option gets at least two votes and a majority. The receipt includes dissent and a rollback route.
- When a known usage window reaches 3% remaining, the launcher blocks additional delegated turns for that provider. At a safe stopping point, use `save_team_handoff` to save the summary, next step, and individual subagent notes. Existing interactive sessions follow their own workspace’s checkpoint instructions. A Bridge installation with compatible quota collectors can report Codex and Claude percentages. A failed probe does not erase the last successful reading: it is kept in `stateDirectory` with each window's reset time (Codex reports it; Claude's reset text is parsed, bounded by observation time plus the window length), and while a window has not reset its percentage still counts toward the 3% gate (`team_status` shows `source: "last-reading"`). Only when every window of the last reading has reset, or no probe ever succeeded, is the quota `unknown`; an unknown quota still lets the turn start, but `team_status` gives `unknownReason` and the wrapper logs a `Quota unknown` line. Antigravity has no quota collector and reaches the fallback path on confirmed provider failure.

The repository ships the coordinator and config template. The external Bridge checkout, credentials, local state, transcripts, and development workspaces are installed or created on each host. Keep local configuration and runtime data outside commits. Publishing and production operations run through the host’s established authorization and deployment process.

Run `npm test` for local vote, handoff, quota, provider-argument and verification-forwarding checks (the last runs `src/server.mjs` against the fake Bridge in `test-fixtures/`).
