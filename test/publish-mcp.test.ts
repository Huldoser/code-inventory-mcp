import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { publishMcp, serverManifestsEqual } from '../scripts/publish-mcp.ts';

interface FixtureManifests {
  pkg?: Record<string, unknown>;
  server?: Record<string, unknown>;
}

function makeFixtureRepo(overrides: FixtureManifests = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'code-inventory-mcp-publish-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

  const pkg = {
    name: 'code-inventory-mcp',
    version: '0.1.0',
    mcpName: 'io.github.Huldoser/code-inventory',
    ...overrides.pkg,
  };

  const server = {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'io.github.Huldoser/code-inventory',
    title: 'Code Inventory',
    description: 'Static JS/TS/Vue/Svelte/Astro usage, call graph, reachability, boundaries, cycles, deps & impact.',
    repository: {
      url: 'https://github.com/Huldoser/code-inventory-mcp',
      source: 'github',
    },
    version: '0.1.0',
    websiteUrl: 'https://huldoser.github.io/code-inventory/',
    packages: [
      {
        registryType: 'npm',
        registryBaseUrl: 'https://registry.npmjs.org',
        identifier: 'code-inventory-mcp',
        version: '0.1.0',
        transport: { type: 'stdio' },
        packageArguments: [
          {
            type: 'named',
            name: '--root',
            description: 'Root directory to analyze.',
            format: 'filepath',
            valueHint: 'directory',
            isRequired: false,
          },
        ],
      },
    ],
    ...overrides.server,
  };

  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  writeFileSync(join(dir, 'server.json'), `${JSON.stringify(server, null, 2)}\n`, 'utf8');
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseFetchUrl(input: Parameters<typeof globalThis.fetch>[0]): URL {
  if (input instanceof URL) {
    return input;
  }
  return new URL(typeof input === 'string' ? input : input.url);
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

function toGoSerializedServer(server: Record<string, unknown>): Record<string, unknown> {
  // Mirrors Go's json.Marshal behavior: reordered keys and omitted `isRequired: false`.
  const packages = server.packages as Record<string, unknown>[];
  return {
    version: server.version,
    description: server.description,
    name: server.name,
    $schema: server.$schema,
    title: server.title,
    websiteUrl: server.websiteUrl,
    repository: server.repository,
    packages: packages.map((pkg) => ({
      identifier: pkg.identifier,
      registryBaseUrl: pkg.registryBaseUrl,
      registryType: pkg.registryType,
      transport: pkg.transport,
      version: pkg.version,
      packageArguments: (pkg.packageArguments as Record<string, unknown>[]).map((arg) => {
        const copy = { ...arg };
        if (copy.isRequired === false) {
          delete copy.isRequired;
        }
        return copy;
      }),
    })),
  };
}

describe('publishMcp manifest validation and syncing', () => {
  it('rejects server.json name/version/package mismatches and private packages', async () => {
    const noopFetch: typeof globalThis.fetch = async () => {
      throw new Error('fetch should not be called on manifest mismatch');
    };

    const badName = makeFixtureRepo({
      server: { name: 'io.github.Other/code-inventory' },
    });
    await expect(publishMcp({ rootDir: badName, fetch: noopFetch })).rejects.toThrow(
      /server\.json "name".*does not match package\.json "mcpName"/,
    );

    const badVersion = makeFixtureRepo({
      server: { version: '0.2.0' },
    });
    await expect(publishMcp({ rootDir: badVersion, fetch: noopFetch })).rejects.toThrow(
      /server\.json "version".*does not match package\.json "version"/,
    );

    const badPkgIdentifier = makeFixtureRepo({
      server: {
        packages: [
          {
            registryType: 'npm',
            registryBaseUrl: 'https://registry.npmjs.org',
            identifier: 'wrong-package',
            version: '0.1.0',
            transport: { type: 'stdio' },
          },
        ],
      },
    });
    await expect(publishMcp({ rootDir: badPkgIdentifier, fetch: noopFetch })).rejects.toThrow(
      /packages\[0\]\.identifier.*does not match package\.json "name"/,
    );

    const badPkgVersion = makeFixtureRepo({
      server: {
        packages: [
          {
            registryType: 'npm',
            registryBaseUrl: 'https://registry.npmjs.org',
            identifier: 'code-inventory-mcp',
            version: '0.0.9',
            transport: { type: 'stdio' },
          },
        ],
      },
    });
    await expect(publishMcp({ rootDir: badPkgVersion, fetch: noopFetch })).rejects.toThrow(
      /packages\[0\]\.version.*does not match package\.json "version"/,
    );

    const badRegistryUrl = makeFixtureRepo({
      server: {
        packages: [
          {
            registryType: 'npm',
            registryBaseUrl: 'https://evil.example.com',
            identifier: 'code-inventory-mcp',
            version: '0.1.0',
            transport: { type: 'stdio' },
          },
        ],
      },
    });
    await expect(publishMcp({ rootDir: badRegistryUrl, fetch: noopFetch })).rejects.toThrow(/registryBaseUrl/);

    const privatePkg = makeFixtureRepo({
      pkg: { private: true },
    });
    await expect(publishMcp({ rootDir: privatePkg, fetch: noopFetch })).rejects.toThrow(/"private": true/);

    await expect(publishMcp({ rootDir: badVersion, sync: true, publish: true, fetch: noopFetch })).rejects.toThrow(
      /Cannot combine --sync and --publish/,
    );
  });

  it('syncs server.json versions from package.json with sync: true', async () => {
    const dir = makeFixtureRepo({
      pkg: { version: '0.2.0' },
      server: {
        version: '0.1.0',
        packages: [
          {
            registryType: 'npm',
            registryBaseUrl: 'https://registry.npmjs.org',
            identifier: 'code-inventory-mcp',
            version: '0.1.0',
            transport: { type: 'stdio' },
          },
        ],
      },
    });
    const out = makeLogBuffer();

    const first = await publishMcp({ rootDir: dir, sync: true, stdout: out.stream });
    expect(first).toEqual({
      mode: 'sync',
      name: 'io.github.Huldoser/code-inventory',
      version: '0.2.0',
      packageName: 'code-inventory-mcp',
      synced: true,
    });

    const updated = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8')) as {
      version: string;
      packages: { version: string }[];
    };
    expect(updated.version).toBe('0.2.0');
    expect(updated.packages[0]?.version).toBe('0.2.0');

    const second = await publishMcp({ rootDir: dir, sync: true, stdout: out.stream });
    expect(second.synced).toBe(false);
  });

  it('normalizes key order and Go omitempty false booleans in serverManifestsEqual', () => {
    const local = {
      name: 'io.github.Huldoser/code-inventory',
      packages: [{ packageArguments: [{ type: 'named', name: '--root', isRequired: false }] }],
    };
    const fromRegistry = {
      packages: [{ packageArguments: [{ name: '--root', type: 'named' }] }],
      name: 'io.github.Huldoser/code-inventory',
    };
    const requiredTrue = {
      packages: [{ packageArguments: [{ name: '--root', type: 'named', isRequired: true }] }],
      name: 'io.github.Huldoser/code-inventory',
    };

    expect(serverManifestsEqual(local, fromRegistry)).toBe(true);
    expect(serverManifestsEqual(local, requiredTrue)).toBe(false);
  });
});

describe('publishMcp dry-run validation', () => {
  it('retries npm CDN propagation, validates via /v0/validate, and skips publishing', async () => {
    const dir = makeFixtureRepo();
    const out = makeLogBuffer();
    const calls: { method: string; url: string }[] = [];
    let npmAttempts = 0;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push({ method, url });

      if (url === 'https://registry.npmjs.org/code-inventory-mcp/0.1.0') {
        npmAttempts += 1;
        if (npmAttempts < 3) {
          return jsonResponse({ error: 'Not found' }, 404);
        }
        return jsonResponse({
          name: 'code-inventory-mcp',
          version: '0.1.0',
          mcpName: 'io.github.Huldoser/code-inventory',
        });
      }

      if (url === 'https://registry.modelcontextprotocol.io/v0/validate' && method === 'POST') {
        return jsonResponse({ valid: true, issues: [] });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const sleepDelays: number[] = [];
    const result = await publishMcp({
      rootDir: dir,
      publish: false,
      npmRetryAttempts: 4,
      npmRetryDelayMs: 25,
      fetch: mockFetch,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
      stdout: out.stream,
    });

    expect(result).toEqual({
      mode: 'dry-run',
      name: 'io.github.Huldoser/code-inventory',
      version: '0.1.0',
      packageName: 'code-inventory-mcp',
    });
    expect(npmAttempts).toBe(3);
    expect(sleepDelays).toEqual([25, 25]);
    expect(calls).toEqual([
      { method: 'GET', url: 'https://registry.npmjs.org/code-inventory-mcp/0.1.0' },
      { method: 'GET', url: 'https://registry.npmjs.org/code-inventory-mcp/0.1.0' },
      { method: 'GET', url: 'https://registry.npmjs.org/code-inventory-mcp/0.1.0' },
      { method: 'POST', url: 'https://registry.modelcontextprotocol.io/v0/validate' },
    ]);
    expect(out.text).toContain('Dry run complete');
  });

  it('fails immediately on npm mcpName mismatch and on /v0/validate issues', async () => {
    const dir = makeFixtureRepo();
    const out = makeLogBuffer();

    let npmCalls = 0;
    const mismatchFetch: typeof globalThis.fetch = async () => {
      npmCalls += 1;
      return jsonResponse({
        name: 'code-inventory-mcp',
        version: '0.1.0',
        mcpName: 'io.github.Wrong/name',
      });
    };

    await expect(
      publishMcp({
        rootDir: dir,
        npmRetryAttempts: 3,
        npmRetryDelayMs: 0,
        fetch: mismatchFetch,
        sleep: async () => {},
        stdout: out.stream,
      }),
    ).rejects.toThrow(/mcpName mismatch/);
    expect(npmCalls).toBe(1);

    const invalidManifestFetch: typeof globalThis.fetch = async (input) => {
      const url = parseFetchUrl(input);
      if (url.hostname === 'registry.npmjs.org') {
        return jsonResponse({
          name: 'code-inventory-mcp',
          version: '0.1.0',
          mcpName: 'io.github.Huldoser/code-inventory',
        });
      }
      return jsonResponse({
        valid: false,
        issues: [{ path: 'description', severity: 'error', message: 'expected length <= 100' }],
      });
    };

    await expect(
      publishMcp({
        rootDir: dir,
        npmRetryAttempts: 1,
        npmRetryDelayMs: 0,
        fetch: invalidManifestFetch,
        sleep: async () => {},
        stdout: out.stream,
      }),
    ).rejects.toThrow(/description: expected length <= 100/);
  });
});

describe('publishMcp idempotent check and OIDC publish flow', () => {
  it('succeeds idempotently when the exact version is already published with matching manifest', async () => {
    const dir = makeFixtureRepo();
    const localServer = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8')) as Record<string, unknown>;
    const out = makeLogBuffer();
    const calls: string[] = [];

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(`${init?.method ?? 'GET'} ${url}`);

      if (url === 'https://registry.npmjs.org/code-inventory-mcp/0.1.0') {
        return jsonResponse({
          name: 'code-inventory-mcp',
          version: '0.1.0',
          mcpName: 'io.github.Huldoser/code-inventory',
        });
      }
      if (url === 'https://registry.modelcontextprotocol.io/v0/validate') {
        return jsonResponse({ valid: true, issues: [] });
      }
      if (
        url ===
        'https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Huldoser%2Fcode-inventory/versions/0.1.0'
      ) {
        return jsonResponse({
          server: toGoSerializedServer(localServer),
          _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
        });
      }
      throw new Error(`Unexpected call: ${url}`);
    };

    const result = await publishMcp({
      rootDir: dir,
      publish: true,
      env: { GITHUB_REF: 'refs/heads/main' },
      fetch: mockFetch,
      sleep: async () => {},
      stdout: out.stream,
    });

    expect(result).toEqual({
      mode: 'already-published',
      name: 'io.github.Huldoser/code-inventory',
      version: '0.1.0',
      packageName: 'code-inventory-mcp',
    });
    expect(calls).toHaveLength(3);
    expect(out.text).toContain('already published');
  });

  it('refuses to overwrite when the same version is already published with a different manifest', async () => {
    const dir = makeFixtureRepo();
    const localServer = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8')) as Record<string, unknown>;
    const out = makeLogBuffer();

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = parseFetchUrl(input);
      if (url.hostname === 'registry.npmjs.org') {
        return jsonResponse({
          name: 'code-inventory-mcp',
          version: '0.1.0',
          mcpName: 'io.github.Huldoser/code-inventory',
        });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname === '/v0/validate') {
        return jsonResponse({ valid: true, issues: [] });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname.startsWith('/v0.1/servers/')) {
        return jsonResponse({
          server: { ...toGoSerializedServer(localServer), description: 'Different published description' },
        });
      }
      throw new Error(`Unexpected call: ${url.href}`);
    };

    await expect(
      publishMcp({
        rootDir: dir,
        publish: true,
        env: { GITHUB_REF: 'refs/heads/main' },
        fetch: mockFetch,
        sleep: async () => {},
        stdout: out.stream,
      }),
    ).rejects.toThrow(/already published.*different manifest/);
  });

  it('executes full GitHub Actions OIDC exchange, publish, and read-back verification without logging secrets', async () => {
    const dir = makeFixtureRepo();
    const localServer = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8')) as Record<string, unknown>;
    const out = makeLogBuffer();

    const requestToken = 'gh-actions-request-token-super-secret';
    const oidcJwt = 'gh-oidc-jwt-super-secret';
    const registryJwt = 'mcp-registry-jwt-super-secret';

    let published = false;
    const steps: string[] = [];

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const parsed = parseFetchUrl(input);
      const url = parsed.href;
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);

      if (url === 'https://registry.npmjs.org/code-inventory-mcp/0.1.0' && method === 'GET') {
        steps.push('npm');
        return jsonResponse({
          name: 'code-inventory-mcp',
          version: '0.1.0',
          mcpName: 'io.github.Huldoser/code-inventory',
        });
      }

      if (url === 'https://registry.modelcontextprotocol.io/v0/validate' && method === 'POST') {
        steps.push('validate');
        expect(JSON.parse(String(init?.body))).toEqual(localServer);
        return jsonResponse({ valid: true, issues: [] });
      }

      if (
        url ===
          'https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Huldoser%2Fcode-inventory/versions/0.1.0' &&
        method === 'GET'
      ) {
        if (!published) {
          steps.push('check-existing');
          return jsonResponse({ title: 'Not Found', status: 404, detail: 'Server not found' }, 404);
        }
        steps.push('read-back');
        return jsonResponse({
          server: toGoSerializedServer(localServer),
          _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
        });
      }

      if (
        parsed.origin === 'https://token.actions.githubusercontent.example' &&
        parsed.pathname === '/oidc' &&
        method === 'GET'
      ) {
        steps.push('gh-oidc');
        expect(parsed.searchParams.get('audience')).toBe('https://registry.modelcontextprotocol.io');
        expect(headers.get('authorization')).toBe(`Bearer ${requestToken}`);
        return jsonResponse({ value: oidcJwt });
      }

      if (url === 'https://registry.modelcontextprotocol.io/v0/auth/github-oidc' && method === 'POST') {
        steps.push('exchange-oidc');
        expect(JSON.parse(String(init?.body))).toEqual({ oidc_token: oidcJwt });
        return jsonResponse({ registry_token: registryJwt, expires_at: 1999999999 });
      }

      if (url === 'https://registry.modelcontextprotocol.io/v0/publish' && method === 'POST') {
        steps.push('publish');
        expect(headers.get('authorization')).toBe(`Bearer ${registryJwt}`);
        expect(JSON.parse(String(init?.body))).toEqual(localServer);
        published = true;
        return jsonResponse({ server: toGoSerializedServer(localServer), _meta: {} });
      }

      throw new Error(`Unexpected call: ${method} ${url}`);
    };

    const result = await publishMcp({
      rootDir: dir,
      publish: true,
      env: {
        GITHUB_REF: 'refs/heads/main',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.example/oidc?sig=1',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken,
      },
      fetch: mockFetch,
      sleep: async () => {},
      stdout: out.stream,
    });

    expect(result).toEqual({
      mode: 'published',
      name: 'io.github.Huldoser/code-inventory',
      version: '0.1.0',
      packageName: 'code-inventory-mcp',
    });
    expect(steps).toEqual(['npm', 'validate', 'check-existing', 'gh-oidc', 'exchange-oidc', 'publish', 'read-back']);
    expect(out.text).not.toContain(requestToken);
    expect(out.text).not.toContain(oidcJwt);
    expect(out.text).not.toContain(registryJwt);
  });

  it('rejects non-main refs, missing OIDC env vars, and never leaks auth response bodies', async () => {
    const dir = makeFixtureRepo();
    const out = makeLogBuffer();
    const sensitiveAuthBody = 'INTERNAL_JWT_SECRET_DEBUG_TRACE_12345';

    await expect(
      publishMcp({
        rootDir: dir,
        publish: true,
        env: { GITHUB_REF: 'refs/heads/feat/not-main' },
        fetch: async () => {
          throw new Error('fetch should not run on non-main ref');
        },
        stdout: out.stream,
      }),
    ).rejects.toThrow(/expected refs\/heads\/main/);

    const missingEnvFetch: typeof globalThis.fetch = async (input) => {
      const url = parseFetchUrl(input);
      if (url.hostname === 'registry.npmjs.org') {
        return jsonResponse({
          name: 'code-inventory-mcp',
          version: '0.1.0',
          mcpName: 'io.github.Huldoser/code-inventory',
        });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname === '/v0/validate') {
        return jsonResponse({ valid: true, issues: [] });
      }
      return jsonResponse({ title: 'Not Found' }, 404);
    };

    await expect(
      publishMcp({
        rootDir: dir,
        publish: true,
        env: { GITHUB_REF: 'refs/heads/main' },
        fetch: missingEnvFetch,
        sleep: async () => {},
        stdout: out.stream,
      }),
    ).rejects.toThrow(/ACTIONS_ID_TOKEN_REQUEST_URL/);

    const authFailFetch: typeof globalThis.fetch = async (input) => {
      const url = parseFetchUrl(input);
      if (url.hostname === 'registry.npmjs.org') {
        return jsonResponse({
          name: 'code-inventory-mcp',
          version: '0.1.0',
          mcpName: 'io.github.Huldoser/code-inventory',
        });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname === '/v0/validate') {
        return jsonResponse({ valid: true, issues: [] });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname.startsWith('/v0.1/servers/')) {
        return jsonResponse({ title: 'Not Found' }, 404);
      }
      if (url.hostname === 'token.actions.githubusercontent.example') {
        return jsonResponse({ value: 'oidc-token-secret' });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname === '/v0/auth/github-oidc') {
        return new Response(sensitiveAuthBody, { status: 401 });
      }
      throw new Error(`Unexpected call: ${url.href}`);
    };

    let caughtError: unknown;
    try {
      await publishMcp({
        rootDir: dir,
        publish: true,
        env: {
          GITHUB_REF: 'refs/heads/main',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.example/oidc',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token-secret',
        },
        fetch: authFailFetch,
        sleep: async () => {},
        stdout: out.stream,
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const errorMessage = (caughtError as Error).message;
    expect(errorMessage).toContain('HTTP 401');
    expect(errorMessage).not.toContain(sensitiveAuthBody);
    expect(errorMessage).not.toContain('oidc-token-secret');
    expect(errorMessage).not.toContain('req-token-secret');
  });

  it('fails if post-publish read-back manifest does not match local server.json', async () => {
    const dir = makeFixtureRepo();
    const localServer = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8')) as Record<string, unknown>;
    const out = makeLogBuffer();
    let published = false;

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = parseFetchUrl(input);
      if (url.hostname === 'registry.npmjs.org') {
        return jsonResponse({
          name: 'code-inventory-mcp',
          version: '0.1.0',
          mcpName: 'io.github.Huldoser/code-inventory',
        });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname === '/v0/validate') {
        return jsonResponse({ valid: true, issues: [] });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname.startsWith('/v0.1/servers/')) {
        if (!published) {
          return jsonResponse({ title: 'Not Found' }, 404);
        }
        return jsonResponse({
          server: { ...toGoSerializedServer(localServer), title: 'Corrupted Title' },
        });
      }
      if (url.hostname === 'token.actions.githubusercontent.example') {
        return jsonResponse({ value: 'oidc-jwt' });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname === '/v0/auth/github-oidc') {
        return jsonResponse({ registry_token: 'registry-jwt', expires_at: 1999999999 });
      }
      if (url.hostname === 'registry.modelcontextprotocol.io' && url.pathname === '/v0/publish') {
        published = true;
        return jsonResponse({ server: toGoSerializedServer(localServer), _meta: {} });
      }
      throw new Error(`Unexpected call: ${url.href}`);
    };

    await expect(
      publishMcp({
        rootDir: dir,
        publish: true,
        readBackRetryAttempts: 1,
        readBackRetryDelayMs: 0,
        env: {
          GITHUB_REF: 'refs/heads/main',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.example/oidc',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token',
        },
        fetch: mockFetch,
        sleep: async () => {},
        stdout: out.stream,
      }),
    ).rejects.toThrow(/read-back.*did not match/);
  });
});
