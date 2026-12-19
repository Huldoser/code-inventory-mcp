# Contributing

Thanks for helping. Bug reports with a minimal reproduction or JSON-RPC transcript are the most useful contribution.

## Setup

Use the Node.js version in [.node-version](.node-version), which CI uses too, then:

```sh
npm install --ignore-scripts --no-audit
npm run check
```

No dependency needs an install script, so installs skip them.

> **Pre-publish note:** During local companion development, `package.json` points `"code-inventory"` at
> `"file:../code-inventory"`. Before publishing `code-inventory-mcp` to npm, switch `"code-inventory"` to the published
> `code-inventory` semver range (for example `"^0.10.0"`), regenerate `package-lock.json`, and run `npm run check`.

| Command                               | Does                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `npm run check`                       | Everything CI checks: typecheck, build, lint, tests, and formatting.                     |
| `npm run typecheck`                   | Type checks `src/`, `test/`, and `vitest.config.ts`.                                     |
| `npm run build`                       | Compiles `src/` to `dist/`.                                                              |
| `npm run lint`                        | Checks ESLint rules on `src/` and `test/*.test.ts`.                                      |
| `npm test`                            | Runs the Vitest suite. End-to-end tests spawn `dist/bin.js`, so build first.             |
| `npm run format:check`                | Checks formatting without rewriting files. `npx prettier --write <files>` rewrites them. |
| `npm pack --dry-run --ignore-scripts` | Lists the files the package would publish, as CI does.                                   |
| `npx changeset`                       | Writes a changeset for your change.                                                      |

## How the code is laid out

- `src/index.ts` exports `parseArgs`, `formatHelp`, `createCodeInventoryMcpServer`, and `runStdioServer`.
- `src/bin.ts` is the `code-inventory-mcp` stdio binary.
- `server.json` is the MCP Registry manifest matching `package.json` (`mcpName` and `version`).
- `test/mcp-server.test.ts` tests CLI option parsing, MCP protocol handling, stdio subprocess execution, signal shutdown,
  and `server.json` manifest validity.

## Dependencies

`code-inventory-mcp` keeps zero runtime dependencies beyond `code-inventory`. Development dependencies are pinned to
exact versions and documented in [THIRD_PARTY.md](THIRD_PARTY.md).

## Releases

Before releasing a new version:

1. Ensure `package.json` references a published `code-inventory` semver range (not a `file:` reference).
2. Run `npx changeset version` to bump `package.json` and update `CHANGELOG.md`.
3. Keep `server.json` (`version` and `packages[0].version`) in sync with `package.json`.
4. Refresh `package-lock.json` (`npm install --package-lock-only --ignore-scripts --no-audit`) and run `npm run check`.
5. Publish through the repository release workflow after checks pass.
