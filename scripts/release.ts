import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_REPO = 'Huldoser/code-inventory-mcp';
const STABLE_VERSION_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_WAIT_ATTEMPTS = 6;
const DEFAULT_WAIT_DELAY_MS = 2_000;

export type ReleaseStep = 'create-tag' | 'create-release' | 'done';

export interface ReleaseState {
  tagSha: string | null;
  releaseExists: boolean;
}

export interface OutputStream {
  write(chunk: string): unknown;
}

export interface ShouldReleaseOptions {
  rootDir?: string;
  tagExists?: (tag: string) => boolean;
}

export interface ShouldReleaseResult {
  shouldRelease: boolean;
  version: string;
  tag: string;
  reason: string;
}

export interface WaitForStepOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface GitHubReleasePayload {
  tag: string;
  sha: string;
  name: string;
  body: string;
}

export interface GitHubApi {
  getRefSha(repo: string, ref: string): string | null;
  hasRelease(repo: string, tag: string): boolean;
  createTag(repo: string, tag: string, sha: string): void;
  createRelease(repo: string, payload: GitHubReleasePayload): void;
}

export interface PublishOptions {
  rootDir?: string;
  expectedRepo?: string;
  env?: NodeJS.ProcessEnv;
  api?: GitHubApi;
  waitAttempts?: number;
  waitDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  stdout?: OutputStream;
}

export interface PublishResult {
  version: string;
  tag: string;
  sha: string;
  createdTag: boolean;
  createdRelease: boolean;
}

interface ExecError {
  status?: number | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}

interface GhApiResult {
  status: number;
  stdout: string;
  stderr: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExecError(value: unknown): value is ExecError {
  return typeof value === 'object' && value !== null && ('status' in value || 'stderr' in value || 'stdout' in value);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function defaultRootDir(): string {
  return resolve(fileURLToPath(import.meta.url), '../..');
}

function readPackageInfo(rootDir: string): { version: string; isPrivate: boolean } {
  const pkgPath = join(rootDir, 'package.json');
  let raw: string;
  try {
    raw = readFileSync(pkgPath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read package.json (${pkgPath}): ${message}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse package.json (${pkgPath}): ${message}`, { cause: error });
  }
  if (!isRecord(parsed)) {
    throw new Error('package.json must contain a JSON object.');
  }
  if (typeof parsed.version !== 'string') {
    throw new Error('package.json must contain a string "version" field.');
  }
  return {
    version: parsed.version,
    isPrivate: parsed.private === true,
  };
}

export function releaseNotes(changelog: string, version: string): string | null {
  if (!STABLE_VERSION_RE.test(version)) {
    return null;
  }

  const lines = changelog.replace(/\r\n?/g, '\n').split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;

  let startIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '';
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0] ?? '';
        fenceLength = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLength) {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
      }
      continue;
    }
    if (!inFence && /^##\s/.test(line)) {
      startIndex = i;
      break;
    }
  }

  if (startIndex === -1) {
    return null;
  }

  const heading = (lines[startIndex] ?? '').trimEnd();
  if (heading !== `## ${version}`) {
    return null;
  }

  const bodyLines: string[] = [];
  inFence = false;
  fenceChar = '';
  fenceLength = 0;

  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '';
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0] ?? '';
        fenceLength = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLength) {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
      }
      bodyLines.push(line);
      continue;
    }
    if (!inFence && /^##\s/.test(line)) {
      break;
    }
    bodyLines.push(line);
  }

  const body = bodyLines.join('\n').trim();
  return body.length > 0 ? body : null;
}

export function hasPendingChangesets(changesetDir: string): boolean {
  if (!existsSync(changesetDir)) {
    return false;
  }
  const entries = readdirSync(changesetDir, { withFileTypes: true });
  return entries.some(
    (entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name.toLowerCase() !== 'readme.md',
  );
}

function remoteTagExists(rootDir: string, tag: string): boolean {
  const ref = `refs/tags/${tag}`;
  try {
    const stdout = execFileSync('git', ['ls-remote', '--exit-code', '--tags', 'origin', ref], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return stdout.split(/\r?\n/).some((line) => line.trim().endsWith(`\t${ref}`));
  } catch (error) {
    if (isExecError(error) && error.status === 2) {
      return false;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to check remote tag ${ref} on origin: ${message}`, { cause: error });
  }
}

export function shouldRelease(options: ShouldReleaseOptions = {}): ShouldReleaseResult {
  const rootDir = resolve(options.rootDir ?? defaultRootDir());
  const { version, isPrivate } = readPackageInfo(rootDir);

  if (isPrivate) {
    return {
      shouldRelease: false,
      version,
      tag: '',
      reason: 'package.json is marked private.',
    };
  }

  if (!STABLE_VERSION_RE.test(version)) {
    return {
      shouldRelease: false,
      version,
      tag: '',
      reason: `Version ${JSON.stringify(version)} is not a stable x.y.z release.`,
    };
  }

  const tag = `v${version}`;

  if (hasPendingChangesets(join(rootDir, '.changeset'))) {
    return {
      shouldRelease: false,
      version,
      tag,
      reason: 'Pending changeset files exist in .changeset/.',
    };
  }

  const changelogPath = join(rootDir, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    return {
      shouldRelease: false,
      version,
      tag,
      reason: 'CHANGELOG.md does not exist.',
    };
  }

  const changelog = readFileSync(changelogPath, 'utf8');
  if (releaseNotes(changelog, version) === null) {
    return {
      shouldRelease: false,
      version,
      tag,
      reason: `CHANGELOG.md does not have a leading "## ${version}" section with release notes.`,
    };
  }

  const tagExists = options.tagExists ?? ((targetTag: string) => remoteTagExists(rootDir, targetTag));
  if (tagExists(tag)) {
    return {
      shouldRelease: false,
      version,
      tag,
      reason: `Tag ${tag} already exists on origin.`,
    };
  }

  return {
    shouldRelease: true,
    version,
    tag,
    reason: `Ready to release ${tag}.`,
  };
}

export function nextStep(state: ReleaseState, expectedSha: string): ReleaseStep {
  if (!SHA_RE.test(expectedSha)) {
    throw new Error(`Invalid expected commit SHA: ${JSON.stringify(expectedSha)}.`);
  }
  if (state.tagSha !== null && state.tagSha !== expectedSha) {
    throw new Error(`Immutable tag conflict: existing tag points to ${state.tagSha}, expected ${expectedSha}.`);
  }
  if (state.tagSha === null) {
    return 'create-tag';
  }
  if (!state.releaseExists) {
    return 'create-release';
  }
  return 'done';
}

export async function waitForStep(
  poll: () => ReleaseStep | Promise<ReleaseStep>,
  expected: readonly ReleaseStep[],
  options: WaitForStepOptions = {},
): Promise<ReleaseStep> {
  if (expected.length === 0) {
    throw new Error('waitForStep requires at least one expected step.');
  }

  const attempts = Math.max(1, options.attempts ?? DEFAULT_WAIT_ATTEMPTS);
  const delayMs = options.delayMs ?? DEFAULT_WAIT_DELAY_MS;
  const sleepImpl = options.sleep ?? defaultSleep;

  let lastStep: ReleaseStep | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    lastStep = await poll();
    if (expected.includes(lastStep)) {
      return lastStep;
    }
    if (attempt < attempts) {
      await sleepImpl(delayMs);
    }
  }

  throw new Error(
    `Timed out waiting for release step (${expected.join(' | ')}) after ${String(attempts)} attempt${attempts === 1 ? '' : 's'}; last observed step: ${String(lastStep)}.`,
  );
}

function runGhApi(args: string[], env: NodeJS.ProcessEnv, jsonBody?: Record<string, unknown>): GhApiResult {
  const fullArgs = ['api', ...args];
  let input: string | undefined;
  if (jsonBody !== undefined) {
    fullArgs.push('--input', '-');
    input = JSON.stringify(jsonBody);
  }
  try {
    const stdout = execFileSync('gh', fullArgs, {
      encoding: 'utf8',
      env,
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    if (isExecError(error)) {
      const stdout = typeof error.stdout === 'string' ? error.stdout : '';
      const stderr = typeof error.stderr === 'string' ? error.stderr : '';
      return { status: error.status ?? 1, stdout, stderr };
    }
    throw error;
  }
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

const HTTP_STATUS_RE: Record<404 | 422, RegExp> = {
  404: /\bHTTP 404\b/,
  422: /\bHTTP 422\b/,
};

function isHttpStatus(result: GhApiResult, code: 404 | 422): boolean {
  if (HTTP_STATUS_RE[code].test(result.stderr)) {
    return true;
  }
  const parsed = parseJsonSafe(result.stdout);
  if (isRecord(parsed)) {
    return parsed.status === String(code) || parsed.status === code;
  }
  return false;
}

function isAlreadyExistsError(result: GhApiResult): boolean {
  if (!isHttpStatus(result, 422)) {
    return false;
  }
  const combined = `${result.stdout}\n${result.stderr}`;
  return /Reference already exists|already_exists/i.test(combined);
}

function peelAnnotatedTag(repo: string, initialSha: string, env: NodeJS.ProcessEnv): string {
  let currentSha = initialSha;
  for (let hop = 0; hop < 4; hop += 1) {
    const result = runGhApi(['--method', 'GET', `repos/${repo}/git/tags/${currentSha}`], env);
    if (result.status !== 0) {
      throw new Error(`Failed to read annotated tag object ${currentSha}: ${result.stderr.trim() || result.stdout}`);
    }
    const parsed = parseJsonSafe(result.stdout);
    if (!isRecord(parsed) || !isRecord(parsed.object)) {
      throw new Error(`Unexpected annotated tag payload for ${currentSha}.`);
    }
    const nextType = parsed.object.type;
    const nextSha = parsed.object.sha;
    if (typeof nextSha !== 'string' || !SHA_RE.test(nextSha)) {
      throw new Error(`Invalid object SHA in annotated tag ${currentSha}.`);
    }
    if (nextType === 'commit') {
      return nextSha;
    }
    if (nextType !== 'tag') {
      throw new Error(`Unsupported annotated tag target type ${String(nextType)} for ${currentSha}.`);
    }
    currentSha = nextSha;
  }
  throw new Error(`Annotated tag chain exceeded maximum depth starting at ${initialSha}.`);
}

function createGhApi(env: NodeJS.ProcessEnv): GitHubApi {
  return {
    getRefSha(repo: string, ref: string): string | null {
      const result = runGhApi(['--method', 'GET', `repos/${repo}/git/ref/${ref}`], env);
      if (result.status !== 0) {
        if (isHttpStatus(result, 404)) {
          return null;
        }
        throw new Error(`Failed to fetch git ref refs/${ref}: ${result.stderr.trim() || result.stdout}`);
      }
      const parsed = parseJsonSafe(result.stdout);
      const expectedFullRef = `refs/${ref}`;
      const match = Array.isArray(parsed)
        ? parsed.find((item) => isRecord(item) && item.ref === expectedFullRef)
        : isRecord(parsed) && parsed.ref === expectedFullRef
          ? parsed
          : undefined;

      if (!match || !isRecord(match.object)) {
        return null;
      }
      const objectType = match.object.type;
      const objectSha = match.object.sha;
      if (typeof objectSha !== 'string' || !SHA_RE.test(objectSha)) {
        throw new Error(`Unexpected git ref SHA for ${expectedFullRef}.`);
      }
      if (objectType === 'commit') {
        return objectSha;
      }
      if (objectType === 'tag') {
        return peelAnnotatedTag(repo, objectSha, env);
      }
      throw new Error(`Unsupported git ref object type ${String(objectType)} for ${expectedFullRef}.`);
    },

    hasRelease(repo: string, tag: string): boolean {
      const result = runGhApi(['--method', 'GET', `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`], env);
      if (result.status !== 0) {
        if (isHttpStatus(result, 404)) {
          return false;
        }
        throw new Error(`Failed to query GitHub Release ${tag}: ${result.stderr.trim() || result.stdout}`);
      }
      const parsed = parseJsonSafe(result.stdout);
      return isRecord(parsed) && parsed.tag_name === tag && parsed.draft !== true;
    },

    createTag(repo: string, tag: string, sha: string): void {
      const result = runGhApi(['--method', 'POST', `repos/${repo}/git/refs`], env, {
        ref: `refs/tags/${tag}`,
        sha,
      });
      if (result.status !== 0 && !isAlreadyExistsError(result)) {
        throw new Error(`Failed to create immutable tag ${tag}: ${result.stderr.trim() || result.stdout}`);
      }
    },

    createRelease(repo: string, payload: GitHubReleasePayload): void {
      const result = runGhApi(['--method', 'POST', `repos/${repo}/releases`], env, {
        tag_name: payload.tag,
        target_commitish: payload.sha,
        name: payload.name,
        body: payload.body,
        draft: false,
        prerelease: false,
        generate_release_notes: false,
      });
      if (result.status !== 0 && !isAlreadyExistsError(result)) {
        throw new Error(`Failed to create GitHub Release ${payload.tag}: ${result.stderr.trim() || result.stdout}`);
      }
    },
  };
}

export async function publish(options: PublishOptions = {}): Promise<PublishResult> {
  const rootDir = resolve(options.rootDir ?? defaultRootDir());
  const expectedRepo = options.expectedRepo ?? DEFAULT_REPO;
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;

  if (!REPO_RE.test(expectedRepo)) {
    throw new Error(`Invalid expected repository name: ${JSON.stringify(expectedRepo)}.`);
  }

  const repo = env.GITHUB_REPOSITORY;
  if (repo !== expectedRepo) {
    throw new Error(`Refusing to publish for repository ${JSON.stringify(repo)}; expected ${expectedRepo}.`);
  }

  if (env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error(`Refusing to publish from ref ${JSON.stringify(env.GITHUB_REF)}; expected refs/heads/main.`);
  }

  if (env.GITHUB_REF_PROTECTED !== 'true') {
    throw new Error('Refusing to publish from an unprotected ref (GITHUB_REF_PROTECTED must be "true").');
  }

  const sha = env.GITHUB_SHA;
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) {
    throw new Error(`Invalid or missing GITHUB_SHA: ${JSON.stringify(sha)}.`);
  }

  if (typeof env.GH_TOKEN !== 'string' || env.GH_TOKEN.trim().length === 0) {
    throw new Error('GH_TOKEN environment variable is required to publish.');
  }

  const { version, isPrivate } = readPackageInfo(rootDir);
  if (isPrivate) {
    throw new Error('Refusing to publish a private package.');
  }
  if (!STABLE_VERSION_RE.test(version)) {
    throw new Error(`Refusing to publish non-stable version ${JSON.stringify(version)}.`);
  }
  if (hasPendingChangesets(join(rootDir, '.changeset'))) {
    throw new Error('Refusing to publish while pending changeset files exist in .changeset/.');
  }

  const changelogPath = join(rootDir, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    throw new Error('CHANGELOG.md does not exist.');
  }
  const notes = releaseNotes(readFileSync(changelogPath, 'utf8'), version);
  if (notes === null) {
    throw new Error(`CHANGELOG.md does not contain a leading "## ${version}" section with release notes.`);
  }

  const tag = `v${version}`;
  const api = options.api ?? createGhApi(env);

  const mainTip = api.getRefSha(repo, 'heads/main');
  if (mainTip !== sha) {
    throw new Error(
      `Refusing to publish: refs/heads/main tip (${String(mainTip)}) does not match GITHUB_SHA (${sha}).`,
    );
  }

  const waitOptions: WaitForStepOptions = {
    ...(options.waitAttempts !== undefined ? { attempts: options.waitAttempts } : {}),
    ...(options.waitDelayMs !== undefined ? { delayMs: options.waitDelayMs } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  };

  const readStep = (): ReleaseStep =>
    nextStep(
      {
        tagSha: api.getRefSha(repo, `tags/${tag}`),
        releaseExists: api.hasRelease(repo, tag),
      },
      sha,
    );

  let step = readStep();
  let createdTag = false;
  let createdRelease = false;

  if (step === 'create-tag') {
    api.createTag(repo, tag, sha);
    createdTag = true;
    stdout.write(`Created immutable tag ${tag} at ${sha}.\n`);
    step = await waitForStep(readStep, ['create-release', 'done'], waitOptions);
  }

  if (step === 'create-release') {
    api.createRelease(repo, { tag, sha, name: tag, body: notes });
    createdRelease = true;
    stdout.write(`Created GitHub Release ${tag}.\n`);
    step = await waitForStep(readStep, ['done'], waitOptions);
  }

  if (!createdTag && !createdRelease) {
    stdout.write(`Tag ${tag} and GitHub Release already exist at ${sha}.\n`);
  }

  return {
    version,
    tag,
    sha,
    createdTag,
    createdRelease,
  };
}

function writeGitHubOutput(result: ShouldReleaseResult, env: NodeJS.ProcessEnv): void {
  const outputPath = env.GITHUB_OUTPUT;
  if (!outputPath) {
    return;
  }
  const safeVersion = STABLE_VERSION_RE.test(result.version) ? result.version : '';
  const lines = [`should-release=${result.shouldRelease ? 'true' : 'false'}`, `version=${safeVersion}`];
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

function formatHelp(): string {
  return [
    'Usage: node scripts/release.ts <--detect | --publish>',
    '',
    'Options:',
    '  --detect   Check whether HEAD is a releasable stable version and write GITHUB_OUTPUT.',
    '  --publish  Idempotently create immutable v<version> tag and GitHub Release from CHANGELOG.md.',
    '  -h, --help Show this help message.',
    '',
  ].join('\n');
}

async function runCli(argv: string[]): Promise<void> {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      detect: { type: 'boolean', default: false },
      publish: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(formatHelp());
    return;
  }

  if (parsed.values.detect === parsed.values.publish) {
    throw new Error('Specify exactly one of --detect or --publish.');
  }

  if (parsed.values.detect) {
    const result = shouldRelease();
    writeGitHubOutput(result, process.env);
    process.stdout.write(`should-release=${result.shouldRelease ? 'true' : 'false'} (${result.reason})\n`);
    return;
  }

  await publish();
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}
