# Change Log

## 0.0.3

### New
- Reads Claude Code session logs directly, with exact token figures: fresh input, cache reads and writes, output and thinking tokens, model calls, prompts, tool calls and peak context.
- **Data used** on the Claude Code and Codex cards: the files each agent read and changed, the commands it ran (with failures and durations), code searches, web pages and domains, MCP servers, skills, tool errors and how tool calls were permitted.
- **Sessions** list: one row per recent session with its first prompt, totals, its own Data used and, for Claude Code, the subagents it started.
- **Subagents** list for Claude Code: each subagent's type, task, model, tokens, tool calls, files, duration and final report.
- Optional live status for Claude Code through hooks (**Agent Inspector: Enable Claude Code Live Status**): shows whether a session is working, running a tool, waiting for permission, idle or ended. Off until you enable it; your settings are backed up and only Agent Inspector's own entries are added or removed.
- Light / Dark switch on the dashboard. Choosing the same look as VS Code goes back to following the editor theme.
- The Privacy tab lists the files and web domains each agent actually used, from its session log.

### Changed
- Codex sessions are limited to the open workspace folders; rate limits still use all sessions because they are account-wide.
- Redesigned dashboard with clearer, larger text and higher-contrast colours in light and dark themes.
- Extension risk scores were recalibrated so well-known extensions are no longer rated as high risk; obfuscated and minified code is now flagged.
- Settings, scan results and audit history are stored per workspace.

### Fixed
- Several redaction bypasses, case-insensitive pattern handling and validation of custom rules.
- Workspace overrides and workspace trust are respected; scans skip only `node_modules` and `.git`, and hidden folders are now scanned.
- Reset now brings token counters to zero.
- Repeated refreshes no longer pile up, and Codex logs no longer freeze the dashboard.
- Local LLM errors explain when a model is not installed.
- Webviews always load with a content security policy.

## 0.0.1

- Initial release of Agent Inspector.
- Adds estimated token and context tracking for active coding agent sessions.
- Adds model-level usage rows, visible file and folder telemetry, and privacy diagnostics.
- Adds AI Trust Layer security scans, policy controls, Safe Agent mode, scope locks, and rollback support.
