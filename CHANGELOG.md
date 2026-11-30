# Changelog

## 0.5.0 (2026-11-29)

First release since 0.4.1. Unpublished 0.5.0 development spanned the `check` and `score` commands and a rebuilt MCP server mode.

### Added

- `check` command: spawn any stdio MCP server, list its tools, and lint them against the agent-native contract — connect, name, duplicate, description and schema rules, with `--json` and exit 1 on any issue. Works in CI on servers you are building, no config file needed. ([#3](https://github.com/frankxai/mcp-doctor/pull/3))
- `score` command: grade a server's tool surface on seven criteria drawn from the MCP spec, Anthropic's "Writing effective tools for agents", and leading public servers — annotations, titles, service prefix, descriptions, bounded inputs, `outputSchema`, paging. `--min` turns it into a CI gate, `--prefix` for brands that differ from the server name, `--json` for structured output. ([#5](https://github.com/frankxai/mcp-doctor/pull/5))
- `agent-os` preset pack. (fe3da85)
- `score --url` for remote Streamable HTTP servers: the same seven schema criteria plus a separate **2026-07-28 readiness** section (10 points) probing `server/discover`/`supportedVersions`, `resultType`, `CacheableResult` (`ttlMs` + `cacheScope`), `Mcp-Method` header enforcement (`-32020`), and per-request `_meta` versioning (`-32022` with `data.requested`/`data.supported`). Fail-closed: no `initialize` answer in 10s or a 5xx reports 0/10 with the error, never a hang. Text and `--json` carry both scores.
- `eval` command: run an eval file of realistic multi-call tasks against a spawned stdio server, each task checked by a fail-closed JavaScript verifier over the parsed call results (`content` + `structuredContent`) with `node:assert/strict`. `--json` for a machine-readable report; exit 0 only when every task passes, exit 2 for a missing eval file, exit 3 for a malformed one. Ships `evals/starlight-kernel.eval.json` as a worked example against the starlight-kernel judging tools. ([#21](https://github.com/frankxai/mcp-doctor/pull/21))

### Changed

- `serve` rebuilt on the official MCP SDK (`McpServer` + zod): prefixed tool names (`mcp_doctor_*`), titles, read-only annotations, `outputSchema` with `structuredContent`, bounded inputs. Scores 100% on its own `score` bar (was 14%). ([#5](https://github.com/frankxai/mcp-doctor/pull/5))
- MCP SDK dependency updated to the maintained 1.32.1; published package inputs reproduce identically across Linux and Windows. ([#11](https://github.com/frankxai/mcp-doctor/pull/11))
- `serve` reports its actual version from package.json instead of a stale hard-coded one. ([#3](https://github.com/frankxai/mcp-doctor/pull/3))

### Fixed

- False-healthy audits: a full audit now verifies an actual MCP `initialize` + `ping` handshake with owned child cleanup — a process that stays alive or exits cleanly is no longer reported healthy. The health score counts verified probes only, and is null when nothing was verified. ([#7](https://github.com/frankxai/mcp-doctor/pull/7))
- Server stderr no longer reaches MCP results or tier reasons; it moves to a local-only detail field with arg-token redaction. A server with zero tools scores 0 and fails the gate. ([#5](https://github.com/frankxai/mcp-doctor/pull/5))

### Internal

- Release pipeline stages the actual tested archive with OIDC provenance and verifies installed consumers. ([#9](https://github.com/frankxai/mcp-doctor/pull/9), [#10](https://github.com/frankxai/mcp-doctor/pull/10))

## 0.4.1 (2026-02-28)

- Docs: install instructions for all 5 agents, cold-start fix.
- Tighter API key masking, export fixes.

## 0.4.0 (2026-02)

- MCP server mode, multi-agent support (Claude Code, Cursor, Cline, Windsurf, VS Code), `agents` command.

## 0.3.1 (2026-02)

- Comprehensive README, tighter key masking, export fixes.

## 0.3.0 (2026-02)

- Initial public release: audit, duplicates, misplaced-config detection, tier recommendations, preset packs.
