import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { GitHubApi, GitHubReleasePayload, ReleaseStep } from '../scripts/release.ts';
import {
  hasPendingChangesets,
  nextStep,
  publish,
  releaseNotes,
  shouldRelease,
  waitForStep,
} from '../scripts/release.ts';

const VALID_SHA = '1111111111111111111111111111111111111111';
const OTHER_SHA = '2222222222222222222222222222222222222222';
const REPO = 'Huldoser/code-inventory-mcp';

interface FixtureOptions {
  pkg?: Record<string, unknown>;
  changelog?: string | null;
  changesets?: Record<string, string>;
}

function makeFixtureRepo(options: FixtureOptions = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'code-inventory-mcp-release-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

  const pkg = {
    name: 'code-inventory-mcp',
    version: '0.2.0',
    ...options.pkg,
  };
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  if (options.changelog !== null) {
    const changelog =
      options.changelog ??
      ['# code-inventory-mcp', '', '## 0.2.0', '', '### Minor Changes', '', '- Unified release pipeline.', ''].join(
        '\n',
      );
    writeFileSync(join(dir, 'CHANGELOG.md'), changelog, 'utf8');
  }

  if (options.changesets !== undefined) {
    const changesetDir = join(dir, '.changeset');
    mkdirSync(changesetDir, { recursive: true });
    for (const [name, content] of Object.entries(options.changesets)) {
      writeFileSync(join(changesetDir, name), content, 'utf8');
    }
  }

  return dir;
}

function makeLogBuffer() {
  let output = '';
  return {
    stream: {
      write(chunk: string) {
        output += chunk;
      },
    },
    get text() {
      return output;
    },
  };
}

function validPublishEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    GITHUB_REPOSITORY: REPO,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_PROTECTED: 'true',
    GITHUB_SHA: VALID_SHA,
    GH_TOKEN: 'ghs_super_secret_token_value',
    ...overrides,
  };
}

describe('releaseNotes', () => {
  it('extracts the leading version section and stops at the next level-2 heading', () => {
    const changelog = [
      '# code-inventory-mcp',
      '',
      '## 0.2.0',
      '',
      '### Minor Changes',
      '',
      '- Added automated release workflow.',
      '',
      '### Patch Changes',
      '',
      '- Fixed formatting.',
      '',
      '## 0.1.0',
      '',
      '### Minor Changes',
      '',
      '- Initial release.',
      '',
    ].join('\n');

    expect(releaseNotes(changelog, '0.2.0')).toBe(
      [
        '### Minor Changes',
        '',
        '- Added automated release workflow.',
        '',
        '### Patch Changes',
        '',
        '- Fixed formatting.',
      ].join('\n'),
    );
  });

  it('handles CRLF endings, trailing whitespace, and fenced code blocks containing ## headings', () => {
    const changelog = [
      '# code-inventory-mcp',
      '',
      '## 0.2.0   ',
      '',
      '### Minor Changes',
      '',
      '```markdown',
      '## Not a changelog heading',
      '```',
      '',
      '- After code block.',
      '',
      '## 0.1.0',
      '',
      '- Older entry.',
    ].join('\r\n');

    expect(releaseNotes(changelog, '0.2.0')).toBe(
      ['### Minor Changes', '', '```markdown', '## Not a changelog heading', '```', '', '- After code block.'].join(
        '\n',
      ),
    );
  });

  it('returns null when version is not the leading section, is non-stable, or has an empty body', () => {
    const changelog = ['# code-inventory-mcp', '', '## 0.2.0', '', '- Latest.', '', '## 0.1.0', '', '- Older.'].join(
      '\n',
    );

    expect(releaseNotes(changelog, '0.1.0')).toBeNull();
    expect(releaseNotes(changelog, '0.2.0-beta.1')).toBeNull();
    expect(releaseNotes('## 0.2.0-rc.1\n\n- Prerelease.\n', '0.2.0')).toBeNull();
    expect(releaseNotes('# code-inventory-mcp\n\n## 0.2.0\n\n   \n## 0.1.0\n\n- Older.\n', '0.2.0')).toBeNull();
    expect(releaseNotes('# code-inventory-mcp\n\nNo sections yet.\n', '0.2.0')).toBeNull();
  });
});

describe('hasPendingChangesets', () => {
  it('returns false when directory is missing or only has config.json and README.md', () => {
    const dir = makeFixtureRepo({
      changesets: {
        'config.json': '{}\n',
        'README.md': '# Changesets\n',
      },
    });
    mkdirSync(join(dir, '.changeset', 'ignored-dir.md'));

    expect(hasPendingChangesets(join(dir, '.changeset'))).toBe(false);
    expect(hasPendingChangesets(join(dir, '.nonexistent-changeset'))).toBe(false);
  });

  it('returns true when a pending markdown changeset file exists', () => {
    const dir = makeFixtureRepo({
      changesets: {
        'config.json': '{}\n',
        'README.md': '# Changesets\n',
        'brave-lions-roar.md': '---\n"code-inventory-mcp": patch\n---\n\nFix bug.\n',
      },
    });

    expect(hasPendingChangesets(join(dir, '.changeset'))).toBe(true);
  });
});

describe('shouldRelease', () => {
  it('returns shouldRelease: true when all release preconditions are satisfied', () => {
    const dir = makeFixtureRepo({
      changesets: {
        'config.json': '{}\n',
        'README.md': '# Changesets\n',
      },
    });

    const result = shouldRelease({
      rootDir: dir,
      tagExists: () => false,
    });

    expect(result).toEqual({
      shouldRelease: true,
      version: '0.2.0',
      tag: 'v0.2.0',
      reason: 'Ready to release v0.2.0.',
    });
  });

  it('returns shouldRelease: false for private, non-stable, pending changesets, missing/mismatched changelog, or existing tag', () => {
    const privateRepo = makeFixtureRepo({ pkg: { private: true } });
    expect(shouldRelease({ rootDir: privateRepo, tagExists: () => false }).shouldRelease).toBe(false);

    const prereleaseRepo = makeFixtureRepo({ pkg: { version: '0.2.0-rc.1' } });
    expect(shouldRelease({ rootDir: prereleaseRepo, tagExists: () => false }).shouldRelease).toBe(false);

    const buildMetaRepo = makeFixtureRepo({ pkg: { version: '0.2.0+build.1' } });
    expect(shouldRelease({ rootDir: buildMetaRepo, tagExists: () => false }).shouldRelease).toBe(false);

    const pendingRepo = makeFixtureRepo({
      changesets: { 'sunny-frogs-hop.md': '---\n"code-inventory-mcp": minor\n---\n\nFeature.\n' },
    });
    expect(shouldRelease({ rootDir: pendingRepo, tagExists: () => false }).shouldRelease).toBe(false);

    const noChangelogRepo = makeFixtureRepo({ changelog: null });
    expect(shouldRelease({ rootDir: noChangelogRepo, tagExists: () => false }).shouldRelease).toBe(false);

    const staleChangelogRepo = makeFixtureRepo({
      pkg: { version: '0.3.0' },
      changelog: '# code-inventory-mcp\n\n## 0.2.0\n\n- Old.\n',
    });
    expect(shouldRelease({ rootDir: staleChangelogRepo, tagExists: () => false }).shouldRelease).toBe(false);

    const existingTagRepo = makeFixtureRepo();
    const existingTagResult = shouldRelease({ rootDir: existingTagRepo, tagExists: () => true });
    expect(existingTagResult.shouldRelease).toBe(false);
    expect(existingTagResult.reason).toContain('v0.2.0');
  });

  it('checks origin tags via git ls-remote without network access', () => {
    const bareOrigin = mkdtempSync(join(tmpdir(), 'code-inventory-mcp-origin-'));
    onTestFinished(() => rmSync(bareOrigin, { recursive: true, force: true }));
    execFileSync('git', ['init', '--bare', bareOrigin], { stdio: 'ignore' });

    const repoDir = makeFixtureRepo();
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', bareOrigin], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Release 0.2.0'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });

    expect(shouldRelease({ rootDir: repoDir }).shouldRelease).toBe(true);

    execFileSync('git', ['tag', 'v0.2.0'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['push', 'origin', 'refs/tags/v0.2.0'], { cwd: repoDir, stdio: 'ignore' });

    const afterTag = shouldRelease({ rootDir: repoDir });
    expect(afterTag.shouldRelease).toBe(false);
    expect(afterTag.reason).toContain('already exists');
  });
});

describe('nextStep', () => {
  it('determines the next idempotent step for valid release states', () => {
    expect(nextStep({ tagSha: null, releaseExists: false }, VALID_SHA)).toBe('create-tag');
    expect(nextStep({ tagSha: null, releaseExists: true }, VALID_SHA)).toBe('create-tag');
    expect(nextStep({ tagSha: VALID_SHA, releaseExists: false }, VALID_SHA)).toBe('create-release');
    expect(nextStep({ tagSha: VALID_SHA, releaseExists: true }, VALID_SHA)).toBe('done');
  });

  it('rejects immutable tag conflicts and invalid commit SHAs', () => {
    expect(() => nextStep({ tagSha: OTHER_SHA, releaseExists: false }, VALID_SHA)).toThrow(/Immutable tag conflict/);
    expect(() => nextStep({ tagSha: OTHER_SHA, releaseExists: true }, VALID_SHA)).toThrow(/Immutable tag conflict/);
    expect(() => nextStep({ tagSha: null, releaseExists: false }, 'not-a-sha')).toThrow(/Invalid expected commit SHA/);
  });
});

describe('waitForStep', () => {
  it('returns immediately when the expected step is already reached', async () => {
    const delays: number[] = [];
    const step = await waitForStep(() => 'done', ['done'], {
      attempts: 3,
      delayMs: 10,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(step).toBe('done');
    expect(delays).toEqual([]);
  });

  it('polls until one of the expected steps is observed', async () => {
    const observed: ReleaseStep[] = ['create-tag', 'create-tag', 'create-release'];
    let index = 0;
    const delays: number[] = [];

    const step = await waitForStep(
      () => {
        const next = observed[index] ?? 'done';
        index += 1;
        return next;
      },
      ['create-release', 'done'],
      {
        attempts: 4,
        delayMs: 25,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    expect(step).toBe('create-release');
    expect(delays).toEqual([25, 25]);
  });

  it('propagates poll errors immediately and throws on timeout or empty expectations', async () => {
    let calls = 0;
    await expect(
      waitForStep(
        () => {
          calls += 1;
          throw new Error('Immutable tag conflict');
        },
        ['done'],
        { attempts: 5, delayMs: 0, sleep: async () => {} },
      ),
    ).rejects.toThrow(/Immutable tag conflict/);
    expect(calls).toBe(1);

    await expect(
      waitForStep(() => 'create-tag', ['done'], { attempts: 2, delayMs: 0, sleep: async () => {} }),
    ).rejects.toThrow(/Timed out waiting for release step.*last observed step: create-tag/);

    await expect(waitForStep(() => 'done', [])).rejects.toThrow(/at least one expected step/);
  });
});

describe('publish env guards and idempotent flow', () => {
  const unusedApi: GitHubApi = {
    getRefSha() {
      throw new Error('API should not be called when env guards fail');
    },
    hasRelease() {
      throw new Error('API should not be called when env guards fail');
    },
    createTag() {
      throw new Error('API should not be called when env guards fail');
    },
    createRelease() {
      throw new Error('API should not be called when env guards fail');
    },
  };

  it('enforces repository, ref, protection, SHA, token, and main-tip guards', async () => {
    const dir = makeFixtureRepo();

    await expect(
      publish({ rootDir: dir, env: validPublishEnv({ GITHUB_REPOSITORY: 'evil/fork' }), api: unusedApi }),
    ).rejects.toThrow(/Refusing to publish for repository/);

    await expect(
      publish({ rootDir: dir, env: validPublishEnv({ GITHUB_REF: 'refs/heads/feature' }), api: unusedApi }),
    ).rejects.toThrow(/expected refs\/heads\/main/);

    await expect(
      publish({ rootDir: dir, env: validPublishEnv({ GITHUB_REF_PROTECTED: 'false' }), api: unusedApi }),
    ).rejects.toThrow(/GITHUB_REF_PROTECTED/);

    await expect(
      publish({ rootDir: dir, env: validPublishEnv({ GITHUB_REF_PROTECTED: undefined }), api: unusedApi }),
    ).rejects.toThrow(/GITHUB_REF_PROTECTED/);

    await expect(
      publish({ rootDir: dir, env: validPublishEnv({ GITHUB_SHA: 'short-sha' }), api: unusedApi }),
    ).rejects.toThrow(/GITHUB_SHA/);

    await expect(publish({ rootDir: dir, env: validPublishEnv({ GH_TOKEN: '' }), api: unusedApi })).rejects.toThrow(
      /GH_TOKEN/,
    );

    const staleTipApi: GitHubApi = {
      ...unusedApi,
      getRefSha(_repo, ref) {
        if (ref === 'heads/main') {
          return OTHER_SHA;
        }
        throw new Error(`Unexpected ref lookup: ${ref}`);
      },
    };

    await expect(publish({ rootDir: dir, env: validPublishEnv(), api: staleTipApi })).rejects.toThrow(
      /refs\/heads\/main tip.*does not match GITHUB_SHA/,
    );
  });

  it('creates immutable tag and GitHub Release with eventual consistency polling and never logs tokens', async () => {
    const dir = makeFixtureRepo();
    const out = makeLogBuffer();
    const actions: string[] = [];
    const releasePayloads: GitHubReleasePayload[] = [];
    let tagReadCount = 0;
    let releaseReadCount = 0;
    let tagCreated = false;
    let releaseCreated = false;

    const api: GitHubApi = {
      getRefSha(repo, ref) {
        expect(repo).toBe(REPO);
        if (ref === 'heads/main') {
          return VALID_SHA;
        }
        if (ref === 'tags/v0.2.0') {
          if (!tagCreated) {
            return null;
          }
          tagReadCount += 1;
          return tagReadCount >= 2 ? VALID_SHA : null;
        }
        throw new Error(`Unexpected ref: ${ref}`);
      },
      hasRelease(repo, tag) {
        expect(repo).toBe(REPO);
        expect(tag).toBe('v0.2.0');
        if (!releaseCreated) {
          return false;
        }
        releaseReadCount += 1;
        return releaseReadCount >= 2;
      },
      createTag(repo, tag, sha) {
        expect(repo).toBe(REPO);
        expect(tag).toBe('v0.2.0');
        expect(sha).toBe(VALID_SHA);
        actions.push('create-tag');
        tagCreated = true;
      },
      createRelease(repo, payload) {
        expect(repo).toBe(REPO);
        actions.push('create-release');
        releasePayloads.push(payload);
        releaseCreated = true;
      },
    };

    const env = validPublishEnv();
    const result = await publish({
      rootDir: dir,
      env,
      api,
      waitAttempts: 3,
      waitDelayMs: 0,
      sleep: async () => {},
      stdout: out.stream,
    });

    expect(result).toEqual({
      version: '0.2.0',
      tag: 'v0.2.0',
      sha: VALID_SHA,
      createdTag: true,
      createdRelease: true,
    });
    expect(actions).toEqual(['create-tag', 'create-release']);
    expect(releasePayloads).toEqual([
      {
        tag: 'v0.2.0',
        sha: VALID_SHA,
        name: 'v0.2.0',
        body: '### Minor Changes\n\n- Unified release pipeline.',
      },
    ]);
    expect(out.text).not.toContain(env.GH_TOKEN ?? '');
  });

  it('resumes idempotently when tag already exists and no-ops when both tag and release exist', async () => {
    const dir = makeFixtureRepo();
    const out = makeLogBuffer();
    let releaseCreated = false;
    const actions: string[] = [];

    const api: GitHubApi = {
      getRefSha(_repo, ref) {
        if (ref === 'heads/main' || ref === 'tags/v0.2.0') {
          return VALID_SHA;
        }
        return null;
      },
      hasRelease() {
        return releaseCreated;
      },
      createTag() {
        actions.push('create-tag');
      },
      createRelease() {
        actions.push('create-release');
        releaseCreated = true;
      },
    };

    const resumed = await publish({
      rootDir: dir,
      env: validPublishEnv(),
      api,
      waitAttempts: 2,
      waitDelayMs: 0,
      sleep: async () => {},
      stdout: out.stream,
    });
    expect(resumed).toEqual({
      version: '0.2.0',
      tag: 'v0.2.0',
      sha: VALID_SHA,
      createdTag: false,
      createdRelease: true,
    });
    expect(actions).toEqual(['create-release']);

    const noop = await publish({
      rootDir: dir,
      env: validPublishEnv(),
      api,
      waitAttempts: 2,
      waitDelayMs: 0,
      sleep: async () => {},
      stdout: out.stream,
    });
    expect(noop).toEqual({
      version: '0.2.0',
      tag: 'v0.2.0',
      sha: VALID_SHA,
      createdTag: false,
      createdRelease: false,
    });
    expect(actions).toEqual(['create-release']);
  });

  it('refuses to overwrite an existing tag pointing to a different commit SHA', async () => {
    const dir = makeFixtureRepo();
    const api: GitHubApi = {
      getRefSha(_repo, ref) {
        if (ref === 'heads/main') {
          return VALID_SHA;
        }
        if (ref === 'tags/v0.2.0') {
          return OTHER_SHA;
        }
        return null;
      },
      hasRelease() {
        return false;
      },
      createTag() {
        throw new Error('createTag must not be called on conflict');
      },
      createRelease() {
        throw new Error('createRelease must not be called on conflict');
      },
    };

    await expect(publish({ rootDir: dir, env: validPublishEnv(), api })).rejects.toThrow(/Immutable tag conflict/);
  });

  it('runs natively under Node for --help and rejects invalid CLI flag combinations', () => {
    const helpOutput = execFileSync(process.execPath, ['scripts/release.ts', '--help'], {
      encoding: 'utf8',
    });
    expect(helpOutput).toContain('--detect');
    expect(helpOutput).toContain('--publish');

    expect(() =>
      execFileSync(process.execPath, ['scripts/release.ts', '--detect', '--publish'], {
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    ).toThrow(/Specify exactly one of --detect or --publish/);
  });
});
