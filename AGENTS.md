# AGENTS.md

Notes for coding agents working in this repository. People should read CONTRIBUTING.md.

## Commands

- `npm ci --ignore-scripts --no-audit` using the Node.js version in `.node-version`.
- `npm run check` runs every project check: typecheck, build, lint, tests, and formatting. It must pass.
- `npm test` runs the compiled CLI binary (`dist/bin.js`), so run `npm run build` before `npm test`.
- Format files with `npx prettier --write <file>` and review the diff.

## Layout

- `src/index.ts`: public library API (`parseArgs`, `formatHelp`, `createCodeInventoryMcpServer`, `runStdioServer`).
- `src/bin.ts`: thin stdio CLI entrypoint (`code-inventory-mcp`).
- `server.json`: MCP Registry manifest (`https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`).
- `scripts/release.ts`: zero-dependency release detector and idempotent immutable Git tag / GitHub Release publisher (not shipped in npm tarball).
- `scripts/publish-mcp.ts`: zero-dependency MCP Registry manifest sync/validation/OIDC publish script (not shipped in npm tarball).
- `test/mcp-server.test.ts`: argument parsing, in-process protocol, end-to-end stdio subprocess, and manifest tests.
- `test/publish-mcp.test.ts`: unit tests for `scripts/publish-mcp.ts`.
- `test/release.test.ts`: unit tests for `scripts/release.ts`.

## Releases

- Merging a `Release x.y.z` PR into `main` triggers `.github/workflows/release.yml` automatically (`workflow_dispatch` is available as a manual fallback): `detect` (`node scripts/release.ts --detect`, no `npm ci`) → `pack` (`npm run check`, tarball + SHA-256) → `npm` environment approval → `publish` (npm Trusted Publishing, no checkout/`npm ci`) → `github-release` (automatic immutable `v<version>` tag + GitHub Release from `CHANGELOG.md`) and `publish-mcp` (`mcp-registry` environment approval/publish via `node scripts/publish-mcp.ts --publish`).
- Standalone MCP Registry retries remain available via `.github/workflows/publish-mcp.yml`.

## Conventions

- All MCP tools are read-only and never execute code from the analyzed project. Only `change_impact` invokes `git`.
- Relative imports in `src/` end in `.ts`; the build rewrites them. Type-only imports use `import type`.
- `no-console` is on; CLI output writes to `process.stdout` / `process.stderr` directly.
- Always dispose MCP servers (`server.close()` or `using`) in tests and signal handlers so incremental scanners and watchers never leak.
- Keep `package.json` `version`, `mcpName`, and `server.json` (`version`, `name`, `packages[0].version`, `packages[0].identifier`) in sync.
- Keep zero extra runtime dependencies beyond `code-inventory`. Every devDependency is pinned to an exact version and listed in `THIRD_PARTY.md`.
- Changesets: user-facing changes carry one (`npx changeset`). Breaking changes are `minor` before 1.0; never `major`.
