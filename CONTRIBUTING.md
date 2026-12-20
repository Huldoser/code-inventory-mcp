# Contributing

Thanks for helping. Bug reports with a minimal reproduction or JSON-RPC transcript are the most useful contribution.

## Setup

Use the Node.js version in [.node-version](.node-version), which CI uses too, then:

```sh
npm ci --ignore-scripts --no-audit
npm run check
```

No dependency needs an install script, so installs skip them.

| Command                               | Does                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `npm run check`                       | Everything CI checks: typecheck, build, lint, tests, and formatting.                     |
| `npm run typecheck`                   | Type checks `src/`, `scripts/`, `test/`, and `vitest.config.ts`.                         |
| `npm run build`                       | Compiles `src/` to `dist/`.                                                              |
| `npm run lint`                        | Checks ESLint rules on `src/`, `scripts/`, and `test/*.test.ts`.                         |
| `npm test`                            | Runs the Vitest suite. End-to-end tests spawn `dist/bin.js`, so build first.             |
| `npm run format:check`                | Checks formatting without rewriting files. `npx prettier --write <files>` rewrites them. |
| `npm pack --dry-run --ignore-scripts` | Lists the files the package would publish, as CI does.                                   |
| `node scripts/publish-mcp.ts --sync`  | Syncs `server.json` versions from `package.json`.                                        |
| `npx changeset`                       | Writes a changeset for your change.                                                      |

## How the code is laid out

- `src/index.ts` exports `parseArgs`, `formatHelp`, `createCodeInventoryMcpServer`, and `runStdioServer`.
- `src/bin.ts` is the `code-inventory-mcp` stdio binary.
- `server.json` is the MCP Registry manifest matching `package.json` (`mcpName` and `version`).
- `scripts/release.ts` detects releasable commits (`--detect`) and idempotently creates the immutable `v<version>` Git
  tag and GitHub Release from `CHANGELOG.md` (`--publish`, excluded from the npm tarball).
- `scripts/publish-mcp.ts` validates/syncs `server.json`, verifies the published npm version, and publishes to the
  official MCP Registry using GitHub Actions OIDC (excluded from the npm tarball).
- `test/mcp-server.test.ts` tests CLI option parsing, MCP protocol handling, stdio subprocess execution, signal shutdown,
  and `server.json` manifest validity.
- `test/publish-mcp.test.ts` tests `scripts/publish-mcp.ts` manifest checks, version sync, dry-run validation,
  idempotency, and OIDC publish flow.
- `test/release.test.ts` tests `scripts/release.ts` changelog extraction, changeset checks, release detection, state
  machine transitions, polling, and publish environment guards.

## Dependencies

`code-inventory-mcp` keeps zero runtime dependencies beyond `code-inventory`. Development dependencies are pinned to
exact versions and documented in [THIRD_PARTY.md](THIRD_PARTY.md).

## Releases

Publishing uses npm Trusted Publishing (OIDC) and official MCP Registry GitHub OIDC. Both require the repository's `npm`
and `mcp-registry` GitHub Actions environments (scoped to `main`), and an npm Trusted Publisher configured for
`Huldoser/code-inventory-mcp` with workflow `release.yml` and environment `npm`.

Before releasing a new version:

1. On a release branch, run `npx changeset version` to bump `package.json` and update `CHANGELOG.md`.
2. Run `node scripts/publish-mcp.ts --sync` to keep `server.json` (`version` and `packages[0].version`) in sync with
   `package.json`.
3. Refresh `package-lock.json` (`npm install --package-lock-only --ignore-scripts --no-audit`), then run `npm run check`
   and `npm pack --dry-run --ignore-scripts`.
4. Open a `Release x.y.z` PR and merge it into `main` once all CI checks pass.
5. Merging into `main` automatically triggers the **Release** workflow (`.github/workflows/release.yml`, with
   `workflow_dispatch` available as a manual fallback):
   - `detect` (`contents: read`, no `npm ci`) runs `node scripts/release.ts --detect` to verify a stable `x.y.z` version
     in `package.json`, no pending `.changeset/*.md` files, a matching leading `## <version>` section in `CHANGELOG.md`,
     and no existing `refs/tags/v<version>` on `origin`. Normal feature merges short-circuit in a few seconds.
   - `pack` (`contents: read`) builds, runs `npm run check`, packs the tarball, records its SHA-256 digest, and uploads
     it as an artifact.
   - `publish` (`environment: npm`, `id-token: write`, no checkout or `npm ci`) waits for `npm` environment approval,
     verifies the SHA-256 digest, and runs `npm publish ./package.tgz --access public --ignore-scripts --provenance`.
   - `github-release` (`contents: write`) runs automatically after `publish` via `node scripts/release.ts --publish` to
     idempotently create the immutable `v<version>` Git tag (`POST` only) and GitHub Release from `CHANGELOG.md`.
   - `publish-mcp` (`environment: mcp-registry`, `contents: read`, `id-token: write`) waits for `mcp-registry`
     environment approval and runs `node scripts/publish-mcp.ts --publish`, which verifies `code-inventory-mcp@<version>`
     and its `mcpName` on npm, validates `server.json` against `https://registry.modelcontextprotocol.io/v0/validate`,
     checks whether that version already exists identically, exchanges a GitHub Actions OIDC token via
     `/v0/auth/github-oidc`, publishes to `/v0/publish`, and reads back the published entry to confirm equality.
6. To publish or retry MCP Registry publication independently (for example, after an initial bootstrap npm publish), run
   the **Publish MCP Registry** workflow (`.github/workflows/publish-mcp.yml`) manually from `main`.
