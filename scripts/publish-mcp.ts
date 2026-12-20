import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_NPM_REGISTRY_URL = 'https://registry.npmjs.org';
const DEFAULT_MCP_REGISTRY_URL = 'https://registry.modelcontextprotocol.io';
const DEFAULT_NPM_RETRY_ATTEMPTS = 12;
const DEFAULT_NPM_RETRY_DELAY_MS = 5_000;
const DEFAULT_READBACK_RETRY_ATTEMPTS = 3;
const DEFAULT_READBACK_RETRY_DELAY_MS = 2_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const GO_OMITEMPTY_FALSE_KEYS = new Set(['isRequired', 'isSecret', 'isRepeated']);

export interface PackageManifest {
  name: string;
  version: string;
  mcpName: string;
  private?: boolean;
}

export interface ServerPackageEntry {
  registryType: string;
  registryBaseUrl?: string;
  identifier: string;
  version: string;
  [key: string]: unknown;
}

export interface ServerManifest {
  $schema?: string;
  name: string;
  version: string;
  packages: ServerPackageEntry[];
  [key: string]: unknown;
}

export interface OutputStream {
  write(chunk: string): unknown;
}

export interface PublishMcpOptions {
  rootDir?: string;
  publish?: boolean;
  sync?: boolean;
  npmRegistryUrl?: string;
  mcpRegistryUrl?: string;
  npmRetryAttempts?: number;
  npmRetryDelayMs?: number;
  readBackRetryAttempts?: number;
  readBackRetryDelayMs?: number;
  requestTimeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  stdout?: OutputStream;
  stderr?: OutputStream;
}

export interface PublishMcpResult {
  mode: 'sync' | 'dry-run' | 'published' | 'already-published';
  name: string;
  version: string;
  packageName: string;
  synced?: boolean;
}

interface ValidationIssue {
  type?: string;
  path?: string;
  message?: string;
  severity?: string;
}

interface ValidationResponse {
  valid?: boolean;
  issues?: ValidationIssue[] | null;
}

interface ServerRegistryResponse {
  server?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Expected ${label} to be a non-empty string.`);
  }
  return value;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function readJsonFile(filePath: string, label: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read ${label} (${filePath}): ${message}`, { cause: error });
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse ${label} (${filePath}): ${message}`, { cause: error });
  }
}

function parsePackageManifest(raw: unknown): PackageManifest {
  if (!isRecord(raw)) {
    throw new Error('package.json must contain a JSON object.');
  }
  if (raw.private === true) {
    throw new Error('package.json must not have "private": true for publication.');
  }
  const name = assertNonEmptyString(raw.name, 'package.json "name"');
  const version = assertNonEmptyString(raw.version, 'package.json "version"');
  const mcpName = assertNonEmptyString(raw.mcpName, 'package.json "mcpName"');
  return { name, version, mcpName, private: false };
}

function parseServerManifest(raw: unknown): ServerManifest {
  if (!isRecord(raw)) {
    throw new Error('server.json must contain a JSON object.');
  }
  const name = assertNonEmptyString(raw.name, 'server.json "name"');
  const version = assertNonEmptyString(raw.version, 'server.json "version"');
  if (!Array.isArray(raw.packages) || raw.packages.length === 0) {
    throw new Error('server.json "packages" must be a non-empty array.');
  }
  const packages: ServerPackageEntry[] = [];
  for (let i = 0; i < raw.packages.length; i += 1) {
    const entry = raw.packages[i];
    if (!isRecord(entry)) {
      throw new Error(`server.json "packages[${String(i)}]" must be an object.`);
    }
    const registryType = assertNonEmptyString(entry.registryType, `server.json "packages[${String(i)}].registryType"`);
    const identifier = assertNonEmptyString(entry.identifier, `server.json "packages[${String(i)}].identifier"`);
    const entryVersion = assertNonEmptyString(entry.version, `server.json "packages[${String(i)}].version"`);
    packages.push({
      ...entry,
      registryType,
      identifier,
      version: entryVersion,
    });
  }
  return {
    ...raw,
    name,
    version,
    packages,
  };
}

function validateAndOptionallySyncManifests(
  pkg: PackageManifest,
  serverJson: ServerManifest,
  serverJsonPath: string,
  sync: boolean,
): { synced: boolean } {
  if (serverJson.name !== pkg.mcpName) {
    throw new Error(
      `server.json "name" (${JSON.stringify(serverJson.name)}) does not match package.json "mcpName" (${JSON.stringify(pkg.mcpName)}).`,
    );
  }

  const npmEntries = serverJson.packages
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.registryType === 'npm');

  if (npmEntries.length === 0) {
    throw new Error('server.json "packages" must include at least one entry with registryType "npm".');
  }

  for (const { entry, index } of npmEntries) {
    if (entry.identifier !== pkg.name) {
      throw new Error(
        `server.json "packages[${String(index)}].identifier" (${JSON.stringify(entry.identifier)}) does not match package.json "name" (${JSON.stringify(pkg.name)}).`,
      );
    }
    if (entry.registryBaseUrl !== undefined && entry.registryBaseUrl !== DEFAULT_NPM_REGISTRY_URL) {
      throw new Error(
        `server.json "packages[${String(index)}].registryBaseUrl" (${JSON.stringify(entry.registryBaseUrl)}) must be ${JSON.stringify(DEFAULT_NPM_REGISTRY_URL)}.`,
      );
    }
  }

  if (sync) {
    let changed = false;
    if (serverJson.version !== pkg.version) {
      serverJson.version = pkg.version;
      changed = true;
    }
    for (const { entry } of npmEntries) {
      if (entry.version !== pkg.version) {
        entry.version = pkg.version;
        changed = true;
      }
    }
    if (changed) {
      writeFileSync(serverJsonPath, `${JSON.stringify(serverJson, null, 2)}\n`, 'utf8');
    }
    return { synced: changed };
  }

  if (serverJson.version !== pkg.version) {
    throw new Error(
      `server.json "version" (${JSON.stringify(serverJson.version)}) does not match package.json "version" (${JSON.stringify(pkg.version)}). Run with --sync to align versions.`,
    );
  }

  for (const { entry, index } of npmEntries) {
    if (entry.version !== pkg.version) {
      throw new Error(
        `server.json "packages[${String(index)}].version" (${JSON.stringify(entry.version)}) does not match package.json "version" (${JSON.stringify(pkg.version)}). Run with --sync to align versions.`,
      );
    }
  }

  return { synced: false };
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry === undefined) {
      continue;
    }
    // The Go MCP Registry backend serializes optional Input/Argument booleans with `omitempty`,
    // dropping explicit `false` values on read-back. Normalize both sides identically.
    if (GO_OMITEMPTY_FALSE_KEYS.has(key) && entry === false) {
      continue;
    }
    sorted[key] = canonicalizeValue(entry);
  }
  return sorted;
}

export function serverManifestsEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalizeValue(left)) === JSON.stringify(canonicalizeValue(right));
}

function isRetryableStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 425 || status === 429 || status >= 500;
}

async function fetchWithTimeout(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  return fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function verifyNpmPackage(
  pkg: PackageManifest,
  npmRegistryUrl: string,
  retryAttempts: number,
  retryDelayMs: number,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
  sleepImpl: (ms: number) => Promise<void>,
  stdout: OutputStream,
): Promise<void> {
  const packageUrl = `${npmRegistryUrl}/${encodeURIComponent(pkg.name)}/${encodeURIComponent(pkg.version)}`;
  const attempts = Math.max(1, retryAttempts);
  let lastReason = 'unknown error';

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        packageUrl,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
        timeoutMs,
      );
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
      if (attempt < attempts) {
        stdout.write(
          `Waiting for npm package ${pkg.name}@${pkg.version} (attempt ${String(attempt)}/${String(attempts)}: network error)...\n`,
        );
        await sleepImpl(retryDelayMs);
        continue;
      }
      throw new Error(
        `Failed to fetch ${pkg.name}@${pkg.version} from npm after ${String(attempts)} attempts: ${lastReason}`,
        { cause: error },
      );
    }

    if (response.ok) {
      let body: unknown;
      try {
        body = (await response.json()) as unknown;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`npm registry returned invalid JSON for ${pkg.name}@${pkg.version}: ${message}`, {
          cause: error,
        });
      }
      if (!isRecord(body)) {
        throw new Error(`npm registry returned unexpected payload for ${pkg.name}@${pkg.version}.`);
      }
      if (body.name !== pkg.name) {
        throw new Error(
          `npm registry package name mismatch: got ${JSON.stringify(body.name)}, expected ${JSON.stringify(pkg.name)}.`,
        );
      }
      if (body.version !== pkg.version) {
        throw new Error(
          `npm registry package version mismatch: got ${JSON.stringify(body.version)}, expected ${JSON.stringify(pkg.version)}.`,
        );
      }
      if (body.mcpName !== pkg.mcpName) {
        throw new Error(
          `npm registry package mcpName mismatch for ${pkg.name}@${pkg.version}: got ${JSON.stringify(body.mcpName)}, expected ${JSON.stringify(pkg.mcpName)}.`,
        );
      }
      stdout.write(`Verified npm package ${pkg.name}@${pkg.version} (mcpName: ${pkg.mcpName}).\n`);
      return;
    }

    lastReason = `HTTP ${String(response.status)}`;
    if (!isRetryableStatus(response.status) || attempt === attempts) {
      throw new Error(
        `npm package ${pkg.name}@${pkg.version} is not available at ${packageUrl} (${lastReason} after ${String(attempt)} attempt${attempt === 1 ? '' : 's'}).`,
      );
    }

    stdout.write(
      `Waiting for npm package ${pkg.name}@${pkg.version} propagation (attempt ${String(attempt)}/${String(attempts)}: ${lastReason})...\n`,
    );
    await sleepImpl(retryDelayMs);
  }

  throw new Error(`npm package ${pkg.name}@${pkg.version} verification failed (${lastReason}).`);
}

async function extractProblemSummary(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as unknown;
    if (isRecord(body)) {
      const parts: string[] = [];
      if (typeof body.title === 'string' && body.title.length > 0) {
        parts.push(body.title);
      }
      if (typeof body.detail === 'string' && body.detail.length > 0) {
        parts.push(body.detail);
      }
      if (parts.length > 0) {
        return parts.join(': ');
      }
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return `HTTP ${String(response.status)}`;
}

async function validateAgainstMcpRegistry(
  serverJson: ServerManifest,
  mcpRegistryUrl: string,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
  stdout: OutputStream,
): Promise<void> {
  const validateUrl = `${mcpRegistryUrl}/v0/validate`;
  const response = await fetchWithTimeout(
    fetchImpl,
    validateUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(serverJson),
    },
    timeoutMs,
  );

  if (!response.ok) {
    const summary = await extractProblemSummary(response);
    throw new Error(`MCP Registry validation request failed (${summary}).`);
  }

  const result = (await response.json()) as ValidationResponse;
  if (result.valid !== true) {
    const issues = Array.isArray(result.issues) ? result.issues : [];
    const formatted =
      issues.length > 0
        ? issues
            .map((issue) => {
              const path = typeof issue.path === 'string' && issue.path.length > 0 ? issue.path : '<root>';
              const severity = typeof issue.severity === 'string' ? `[${issue.severity}] ` : '';
              const message = typeof issue.message === 'string' ? issue.message : 'validation issue';
              return `${severity}${path}: ${message}`;
            })
            .join('; ')
        : 'unknown validation error';
    throw new Error(`MCP Registry rejected server.json: ${formatted}`);
  }

  stdout.write(`Validated server.json against ${validateUrl}.\n`);
}

async function fetchPublishedServerVersion(
  name: string,
  version: string,
  mcpRegistryUrl: string,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ exists: false } | { exists: true; server: unknown }> {
  const versionUrl = `${mcpRegistryUrl}/v0.1/servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;
  const response = await fetchWithTimeout(
    fetchImpl,
    versionUrl,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
    timeoutMs,
  );

  if (response.status === 404) {
    return { exists: false };
  }

  if (!response.ok) {
    const summary = await extractProblemSummary(response);
    throw new Error(`Failed to query MCP Registry version ${name}@${version} (${summary}).`);
  }

  const payload = (await response.json()) as ServerRegistryResponse;
  if (!isRecord(payload) || !isRecord(payload.server)) {
    throw new Error(`MCP Registry returned an unexpected response while reading ${name}@${version}.`);
  }

  return { exists: true, server: payload.server };
}

async function requestGitHubOidcToken(
  audience: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<string> {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new Error(
      'GitHub Actions OIDC environment variables (ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN) are required to publish. Ensure the job has permissions: id-token: write.',
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(requestUrl);
  } catch {
    throw new Error('ACTIONS_ID_TOKEN_REQUEST_URL is not a valid URL.');
  }
  if (parsedUrl.protocol !== 'https:') {
    throw new Error('ACTIONS_ID_TOKEN_REQUEST_URL must use https.');
  }
  parsedUrl.searchParams.set('audience', audience);

  const response = await fetchWithTimeout(
    fetchImpl,
    parsedUrl.toString(),
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Accept: 'application/json',
      },
    },
    timeoutMs,
  );

  if (!response.ok) {
    throw new Error(`Failed to request GitHub Actions OIDC token (HTTP ${String(response.status)}).`);
  }

  let body: unknown;
  try {
    body = (await response.json()) as unknown;
  } catch {
    throw new Error('GitHub Actions OIDC endpoint returned invalid JSON.');
  }
  if (!isRecord(body) || typeof body.value !== 'string' || body.value.length === 0) {
    throw new Error('GitHub Actions OIDC response did not contain a valid token.');
  }

  return body.value;
}

async function exchangeOidcForRegistryToken(
  oidcToken: string,
  mcpRegistryUrl: string,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<string> {
  const authUrl = `${mcpRegistryUrl}/v0/auth/github-oidc`;
  const response = await fetchWithTimeout(
    fetchImpl,
    authUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ oidc_token: oidcToken }),
    },
    timeoutMs,
  );

  if (!response.ok) {
    throw new Error(`MCP Registry GitHub OIDC authentication failed (HTTP ${String(response.status)}).`);
  }

  let body: unknown;
  try {
    body = (await response.json()) as unknown;
  } catch {
    throw new Error('MCP Registry OIDC authentication returned invalid JSON.');
  }
  if (!isRecord(body) || typeof body.registry_token !== 'string' || body.registry_token.length === 0) {
    throw new Error('MCP Registry OIDC authentication response did not contain a registry token.');
  }

  return body.registry_token;
}

async function publishManifest(
  serverJson: ServerManifest,
  registryToken: string,
  mcpRegistryUrl: string,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
): Promise<void> {
  const publishUrl = `${mcpRegistryUrl}/v0/publish`;
  const response = await fetchWithTimeout(
    fetchImpl,
    publishUrl,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${registryToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(serverJson),
    },
    timeoutMs,
  );

  if (!response.ok) {
    const summary = await extractProblemSummary(response);
    throw new Error(`MCP Registry publish failed (${summary}).`);
  }
}

async function verifyPublishedReadBack(
  serverJson: ServerManifest,
  mcpRegistryUrl: string,
  retryAttempts: number,
  retryDelayMs: number,
  timeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
  sleepImpl: (ms: number) => Promise<void>,
): Promise<void> {
  const attempts = Math.max(1, retryAttempts);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const current = await fetchPublishedServerVersion(
      serverJson.name,
      serverJson.version,
      mcpRegistryUrl,
      timeoutMs,
      fetchImpl,
    );
    if (current.exists) {
      if (!serverManifestsEqual(current.server, serverJson)) {
        throw new Error(
          `MCP Registry read-back for ${serverJson.name}@${serverJson.version} did not match local server.json.`,
        );
      }
      return;
    }
    if (attempt < attempts) {
      await sleepImpl(retryDelayMs);
    }
  }

  throw new Error(
    `Published ${serverJson.name}@${serverJson.version} was not readable on the MCP Registry after ${String(attempts)} attempts.`,
  );
}

export async function publishMcp(options: PublishMcpOptions = {}): Promise<PublishMcpResult> {
  const rootDir = resolve(options.rootDir ?? resolve(fileURLToPath(import.meta.url), '../..'));
  const publish = options.publish ?? false;
  const sync = options.sync ?? false;

  if (publish && sync) {
    throw new Error('Cannot combine --sync and --publish.');
  }

  const npmRegistryUrl = stripTrailingSlash(options.npmRegistryUrl ?? DEFAULT_NPM_REGISTRY_URL);
  const mcpRegistryUrl = stripTrailingSlash(options.mcpRegistryUrl ?? DEFAULT_MCP_REGISTRY_URL);
  const npmRetryAttempts = options.npmRetryAttempts ?? DEFAULT_NPM_RETRY_ATTEMPTS;
  const npmRetryDelayMs = options.npmRetryDelayMs ?? DEFAULT_NPM_RETRY_DELAY_MS;
  const readBackRetryAttempts = options.readBackRetryAttempts ?? DEFAULT_READBACK_RETRY_ATTEMPTS;
  const readBackRetryDelayMs = options.readBackRetryDelayMs ?? DEFAULT_READBACK_RETRY_DELAY_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const sleepImpl = options.sleep ?? defaultSleep;
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;

  const packageJsonPath = resolve(rootDir, 'package.json');
  const serverJsonPath = resolve(rootDir, 'server.json');

  const pkg = parsePackageManifest(readJsonFile(packageJsonPath, 'package.json'));
  const serverJson = parseServerManifest(readJsonFile(serverJsonPath, 'server.json'));

  const { synced } = validateAndOptionallySyncManifests(pkg, serverJson, serverJsonPath, sync);

  if (sync) {
    stdout.write(
      synced
        ? `Synced server.json to ${pkg.name}@${pkg.version} (${pkg.mcpName}).\n`
        : `server.json is already in sync with ${pkg.name}@${pkg.version} (${pkg.mcpName}).\n`,
    );
    return {
      mode: 'sync',
      name: serverJson.name,
      version: serverJson.version,
      packageName: pkg.name,
      synced,
    };
  }

  if (publish && env.GITHUB_REF && env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error(`Refusing to publish MCP Registry entry from ref ${env.GITHUB_REF}; expected refs/heads/main.`);
  }

  await verifyNpmPackage(
    pkg,
    npmRegistryUrl,
    npmRetryAttempts,
    npmRetryDelayMs,
    requestTimeoutMs,
    fetchImpl,
    sleepImpl,
    stdout,
  );

  await validateAgainstMcpRegistry(serverJson, mcpRegistryUrl, requestTimeoutMs, fetchImpl, stdout);

  if (!publish) {
    stdout.write(`Dry run complete for ${serverJson.name}@${serverJson.version}. Pass --publish to publish.\n`);
    return {
      mode: 'dry-run',
      name: serverJson.name,
      version: serverJson.version,
      packageName: pkg.name,
    };
  }

  const existing = await fetchPublishedServerVersion(
    serverJson.name,
    serverJson.version,
    mcpRegistryUrl,
    requestTimeoutMs,
    fetchImpl,
  );

  if (existing.exists) {
    if (serverManifestsEqual(existing.server, serverJson)) {
      stdout.write(
        `${serverJson.name}@${serverJson.version} is already published on the MCP Registry with an identical manifest.\n`,
      );
      return {
        mode: 'already-published',
        name: serverJson.name,
        version: serverJson.version,
        packageName: pkg.name,
      };
    }
    throw new Error(
      `${serverJson.name}@${serverJson.version} is already published on the MCP Registry with a different manifest.`,
    );
  }

  const oidcToken = await requestGitHubOidcToken(mcpRegistryUrl, env, requestTimeoutMs, fetchImpl);
  const registryToken = await exchangeOidcForRegistryToken(oidcToken, mcpRegistryUrl, requestTimeoutMs, fetchImpl);
  await publishManifest(serverJson, registryToken, mcpRegistryUrl, requestTimeoutMs, fetchImpl);
  await verifyPublishedReadBack(
    serverJson,
    mcpRegistryUrl,
    readBackRetryAttempts,
    readBackRetryDelayMs,
    requestTimeoutMs,
    fetchImpl,
    sleepImpl,
  );

  stdout.write(`Published and verified ${serverJson.name}@${serverJson.version} on the MCP Registry.\n`);
  return {
    mode: 'published',
    name: serverJson.name,
    version: serverJson.version,
    packageName: pkg.name,
  };
}

function formatHelp(): string {
  return [
    'Usage: node scripts/publish-mcp.ts [--sync | --publish]',
    '',
    'Options:',
    '  --sync     Sync server.json version fields from package.json and exit.',
    '  --publish  Publish server.json to the official MCP Registry using GitHub Actions OIDC.',
    '  -h, --help Show this help message.',
    '',
    'Without flags, validates server.json against package.json, npm, and the MCP Registry /v0/validate endpoint.',
    '',
  ].join('\n');
}

async function runCli(argv: string[]): Promise<void> {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      publish: { type: 'boolean', default: false },
      sync: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(formatHelp());
    return;
  }

  await publishMcp({
    publish: parsed.values.publish,
    sync: parsed.values.sync,
  });
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}
