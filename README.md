# code-inventory-mcp

Read-only [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for
[code-inventory](https://github.com/Huldoser/code-inventory) — static JavaScript, TypeScript, Vue, Svelte, and Astro
code intelligence over stdio without executing project code.

MCP Registry ID: `io.github.Huldoser/code-inventory`

## What it provides

- **Zero code execution** — reads source files, `tsconfig.json`, and `package.json` manifests statically (only
  `change_impact` runs `git` to compute diffs).
- **Incremental snapshots & optional `--watch`** — caches TypeScript 7.1 native compiler snapshots per directory and
  refreshes incrementally after edits.
- **16 read-only tools** — symbol search, exact reference & call-site counts (direct and polymorphic), transitive
  callers/callees, entry-point reachability & shortest paths, Git change impact, module dependency cycles, architecture
  boundary rules, dependency auditing, module graph exports (JSON/Mermaid/DOT), snapshot diffs, filtered diagnostics,
  and static `code-inventory.json` config scaffolding.
- **Context-sized responses** — compact JSON and `file:line:column` locations kept within 30,000 characters, with
  `limit`/`offset` pagination and `shortened` totals when large lists are trimmed.
- **Zero extra runtime dependencies** — delegates directly to `code-inventory` on Node.js 22.12 or newer.

## Quick start (MCP clients)

### Claude Code

Add via the CLI (uses `$CLAUDE_PROJECT_DIR` automatically when `--root` is omitted):

```sh
claude mcp add code-inventory -- npx -y code-inventory-mcp --watch
```

Or add to `.mcp.json` in your repository root:

```json
{
  "mcpServers": {
    "code-inventory": {
      "command": "npx",
      "args": ["-y", "code-inventory-mcp", "--watch"]
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "code-inventory": {
      "command": "npx",
      "args": ["-y", "code-inventory-mcp", "--root", "${workspaceFolder}", "--watch"]
    }
  }
}
```

### VS Code

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "code-inventory": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "code-inventory-mcp", "--root", "${workspaceFolder}", "--watch"]
    }
  }
}
```

### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "code-inventory": {
      "command": "npx",
      "args": ["-y", "code-inventory-mcp", "--root", "/path/to/project", "--watch"]
    }
  }
}
```

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.code-inventory]
command = "npx"
args = ["-y", "code-inventory-mcp", "--watch"]
```

## CLI options

```sh
code-inventory-mcp [directory] [options]
```

| Option                | Description                                                                             |
| --------------------- | --------------------------------------------------------------------------------------- |
| `--root <path>`       | Root directory to analyze. Defaults to `$CLAUDE_PROJECT_DIR` if non-empty, else `cwd`.  |
| `[directory]`         | Positional alternative to `--root` (cannot be combined with `--root`).                  |
| `--config <file>`     | Explicit path to a `code-inventory.json` configuration file.                            |
| `--no-config`         | Ignore `code-inventory.json` files instead of auto-discovering them.                    |
| `--project <file>`    | TypeScript project config (`tsconfig.json`); repeatable.                                |
| `--exclude <glob>`    | Root-relative glob to exclude from analysis; repeatable.                                |
| `--test <glob>`       | Root-relative glob classified as `test` scope; repeatable.                              |
| `--tooling <glob>`    | Root-relative glob classified as `tooling` scope; repeatable.                           |
| `--production <glob>` | Root-relative glob classified as `production` scope; repeatable.                        |
| `--skip-typecheck`    | Skip semantic typechecking for faster scans on large repositories.                      |
| `--watch`             | Watch analyzed directories for file changes and automatically refresh cached snapshots. |
| `-v`, `--version`     | Print package version and exit.                                                         |
| `-h`, `--help`        | Print usage help and exit.                                                              |

## Tools

All tools are read-only (`readOnlyHint: true`) and accept an optional `directory` argument (relative to `--root`) so
monorepos and multi-package workspaces can be queried from a single server instance.

| Tool               | Description                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `scan_summary`     | Counts, findings totals, diagnostics breakdown, completeness, and limitations.                    |
| `list_symbols`     | Filter declarations by `query`, `kind`, `file`, `scope`, `exportedOnly`, `limit`, and `offset`.   |
| `symbol_usages`    | Resolved references (filterable by `scope`, `limit`, `offset`) and direct/possible call counts.   |
| `list_findings`    | Declarations with no local references found or unused exports (`kind`, `limit`, `offset`).        |
| `callers`          | Transitive incoming calls, constructions, and JSX references (with optional `maxDepth`).          |
| `callees`          | Transitive outgoing calls, constructions, and JSX references (with optional `maxDepth`).          |
| `reachability`     | Trace reachable modules and declarations from entries, globs, workspaces, or framework presets.   |
| `entry_path`       | Find one shortest reachability path from selected entries to a target declaration.                |
| `change_impact`    | Diff a Git revision or commit range (`base..head` / `base...head`) to list touched symbols/tests. |
| `module_cycles`    | Detect strongly connected module dependency cycles (with optional `baselinePath`).                |
| `check_boundaries` | Check declarative `from`/`disallow` import boundary rules and optional `noCycles` prohibition.    |
| `dependency_audit` | Audit external imports vs. `package.json` manifests (unlisted, dev-in-prod, unused).              |
| `module_graph`     | Return the module dependency graph as structured JSON, Mermaid flowchart, or Graphviz DOT.        |
| `diff_inventories` | Compare a saved `schemaVersion` 1 inventory JSON snapshot against a live scan or second snapshot. |
| `list_diagnostics` | Page and filter scan diagnostics by `code`, `file`, `blockingOnly`, `limit`, and `offset`.        |
| `scaffold_config`  | Statically inspect manifests and files to recommend a `code-inventory.json` config and reasons.   |

## Programmatic API

```ts
import { createCodeInventoryMcpServer, parseArgs } from 'code-inventory-mcp';

const { options } = parseArgs(['--root', '.', '--watch'], process.env);
using server = createCodeInventoryMcpServer(options);

const response = server.handleMessage(
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'scan_summary', arguments: {} },
  }),
);
```

Always call `server.close()` (or use `using`) when done so underlying TypeScript 7.1 incremental scanners and file
watchers are disposed cleanly.

## Local development

Requires Node.js 22.12 or newer (development uses [.node-version](.node-version)).

```sh
npm ci --ignore-scripts --no-audit
npm run check
```

## License

MIT — see [LICENSE](LICENSE).
