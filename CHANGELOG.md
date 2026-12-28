# code-inventory-mcp

## 0.2.0

### Minor Changes

- [#7](https://github.com/Huldoser/code-inventory-mcp/pull/7) [`15bdc9b`](https://github.com/Huldoser/code-inventory-mcp/commit/15bdc9b365c5d60a23a0b9f5944e30fce617552c) - Upgrade `code-inventory` from `0.10.0` to `0.11.0`, exposing `list_diagnostics` (16 read-only tools total), native `scaffold_config` with unmatched-entry filtering, 30,000-character context-sized compact responses with `limit`/`offset` pagination, indirect/polymorphic call resolution, JSON-RPC batch support with rewritten `serverInfo`, and compiler process cleanup on failed scans.

## 0.1.0

### Minor Changes

- Initial standalone MCP server package (`code-inventory-mcp`) with MCP Registry manifest (`server.json`, `io.github.Huldoser/code-inventory`), stdio JSON-RPC 2.0 transport, `--root` / `$CLAUDE_PROJECT_DIR` resolution, `--watch` incremental refresh, clean `SIGINT`/`SIGTERM`/stdin-close disposal, and 15 read-only static analysis tools backed by `code-inventory`.
