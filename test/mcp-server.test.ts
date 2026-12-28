import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it, onTestFinished } from 'vitest';
import manifest from '../package.json' with { type: 'json' };
import serverManifest from '../server.json' with { type: 'json' };
import { createCodeInventoryMcpServer, parseArgs } from '../src/index.ts';

const binPath = resolve(import.meta.dirname, '../dist/bin.js');

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'code-inventory-mcp-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, 'src/domain'), { recursive: true });
  mkdirSync(join(dir, 'src/ui'), { recursive: true });

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'fixture-app',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './src/app.ts' },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, 'src/math.ts'),
    `export function normalize(value: string): string {\n  return value.trim().toLowerCase();\n}\n`,
  );
  writeFileSync(
    join(dir, 'src/cycle-a.ts'),
    `import { fromB } from './cycle-b.js';\nexport function fromA(): string {\n  return fromB();\n}\n`,
  );
  writeFileSync(
    join(dir, 'src/cycle-b.ts'),
    `import { fromA } from './cycle-a.js';\nexport function fromB(): string {\n  return typeof fromA === 'function' ? 'ok' : '';\n}\n`,
  );
  writeFileSync(
    join(dir, 'src/ui/view.ts'),
    `export function renderLabel(text: string): string {\n  return \`[\${text}]\`;\n}\n`,
  );
  writeFileSync(
    join(dir, 'src/domain/order.ts'),
    `import { renderLabel } from '../ui/view.js';\nexport function formatOrder(id: string): string {\n  return renderLabel(id);\n}\n`,
  );
  writeFileSync(
    join(dir, 'src/app.ts'),
    [
      `import { normalize } from './math.js';`,
      `import { fromA } from './cycle-a.js';`,
      `import { formatOrder } from './domain/order.js';`,
      `export function main(input: string): string {`,
      `  const cleaned = normalize(input);`,
      `  return formatOrder(cleaned) + fromA();`,
      `}`,
      ``,
    ].join('\n'),
  );

  return dir;
}

describe('parseArgs', () => {
  it('resolves --root, positional directory, $CLAUDE_PROJECT_DIR fallback, and cwd default', () => {
    const withRoot = parseArgs(['--root', './my-project'], { CLAUDE_PROJECT_DIR: '/ignored' });
    expect(withRoot.help).toBe(false);
    expect(withRoot.version).toBe(false);
    expect(withRoot.options.directory).toBe(resolve('./my-project'));

    const withPositional = parseArgs(['./positional-project'], { CLAUDE_PROJECT_DIR: '/ignored' });
    expect(withPositional.options.directory).toBe(resolve('./positional-project'));

    const withEnv = parseArgs([], { CLAUDE_PROJECT_DIR: '/tmp/claude-project' });
    expect(withEnv.options.directory).toBe(resolve('/tmp/claude-project'));

    const withBlankEnv = parseArgs([], { CLAUDE_PROJECT_DIR: '   ' });
    expect(withBlankEnv.options.directory).toBe(resolve(process.cwd()));

    const withCwd = parseArgs([], {});
    expect(withCwd.options.directory).toBe(resolve(process.cwd()));
  });

  it('parses --watch, --skip-typecheck, --config, --no-config, and repeatable scan flags', () => {
    const parsed = parseArgs(
      [
        '--root',
        '/tmp/repo',
        '--config',
        'custom.json',
        '--project',
        'tsconfig.app.json',
        '--project',
        'tsconfig.lib.json',
        '--exclude',
        'generated/**',
        '--exclude',
        'vendor/**',
        '--test',
        '**/*.spec.ts',
        '--tooling',
        'scripts/**',
        '--production',
        'src/**',
        '--skip-typecheck',
        '--watch',
      ],
      {},
    );
    expect(parsed.options).toEqual({
      directory: resolve('/tmp/repo'),
      configPath: 'custom.json',
      watch: true,
      scanOptions: {
        projects: ['tsconfig.app.json', 'tsconfig.lib.json'],
        exclude: ['generated/**', 'vendor/**'],
        scopes: {
          test: ['**/*.spec.ts'],
          tooling: ['scripts/**'],
          production: ['src/**'],
        },
        skipTypecheck: true,
      },
    });

    const noConfig = parseArgs(['--no-config'], {});
    expect(noConfig.options.noConfig).toBe(true);
  });

  it('handles -h/--help and -v/--version', () => {
    expect(parseArgs(['-h'], {}).help).toBe(true);
    expect(parseArgs(['--help'], {}).help).toBe(true);
    expect(parseArgs(['-v'], {}).version).toBe(true);
    expect(parseArgs(['--version'], {}).version).toBe(true);
  });

  it('rejects unknown, empty, and conflicting flags', () => {
    expect(() => parseArgs(['--unknown-flag'], {})).toThrow();
    expect(() => parseArgs(['--root', 'a', 'b'], {})).toThrow(/Cannot combine --root/);
    expect(() => parseArgs(['a', 'b'], {})).toThrow(/at most one directory/);
    expect(() => parseArgs(['--root', '   '], {})).toThrow(/--root must not be empty/);
    expect(() => parseArgs(['--config', 'a.json', '--no-config'], {})).toThrow(/cannot be combined/);
    expect(() => parseArgs(['--config', ''], {})).toThrow(/--config must not be empty/);
    expect(() => parseArgs(['--exclude', ''], {})).toThrow(/--exclude must not be empty/);
    expect(() => parseArgs(['--project', '  '], {})).toThrow(/--project must not be empty/);
  });
});

describe('createCodeInventoryMcpServer (in-process)', () => {
  it('advertises code-inventory-mcp serverInfo, scaffold_config tool, and disposes cleanly via Symbol.dispose', () => {
    const projectDir = makeTempProject();
    using server = createCodeInventoryMcpServer({ directory: projectDir });

    const initRaw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'unit', version: '1.0' } },
      }),
    );
    expect(JSON.parse(initRaw!)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'code-inventory-mcp',
          version: manifest.version,
        },
      },
    });

    const listRaw = server.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const listed = JSON.parse(listRaw!) as {
      result: { tools: { name: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean } }[] };
    };
    expect(listed.result.tools.map((t) => t.name)).toContain('scaffold_config');
    expect(listed.result.tools.map((t) => t.name)).toContain('list_diagnostics');
    expect(listed.result.tools.length).toBe(16);
    for (const tool of listed.result.tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.annotations.readOnlyHint).toBe(true);
    }

    const batchRaw = server.handleMessage(
      JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 'b1',
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'batch', version: '1.0' } },
        },
        { jsonrpc: '2.0', id: 'b2', method: 'ping' },
      ]),
    );
    const batch = JSON.parse(batchRaw!) as { id: string; result: { serverInfo?: { name: string; version: string } } }[];
    expect(batch).toHaveLength(2);
    expect(batch[0]?.result.serverInfo).toEqual({ name: 'code-inventory-mcp', version: manifest.version });
    expect(batch[1]).toEqual({ jsonrpc: '2.0', id: 'b2', result: {} });

    const diagnosticsRaw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'd1',
        method: 'tools/call',
        params: { name: 'list_diagnostics', arguments: {} },
      }),
    );
    const diagnosticsResp = JSON.parse(diagnosticsRaw!) as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(diagnosticsResp.result.isError).toBeUndefined();
    expect(JSON.parse(diagnosticsResp.result.content[0]!.text)).toMatchObject({
      completeness: 'complete',
      total: 0,
      returned: 0,
      diagnostics: [],
    });

    const scaffoldRaw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'scaffold_config', arguments: {} },
      }),
    );
    const scaffoldResp = JSON.parse(scaffoldRaw!) as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(scaffoldResp.result.isError).toBeUndefined();
    const scaffoldData = JSON.parse(scaffoldResp.result.content[0]!.text) as {
      config: { packageEntries?: boolean; entryExports?: boolean };
      reasons: string[];
    };
    expect(scaffoldData.config.packageEntries).toBe(true);
    expect(scaffoldData.config.entryExports).toBe(true);
    expect(scaffoldData.reasons.length).toBeGreaterThan(0);

    const badArgsRaw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'scaffold_config', arguments: [] },
      }),
    );
    expect(JSON.parse(badArgsRaw!)).toMatchObject({ id: 4, error: { code: -32602 } });

    const missingDirRaw = server.handleMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'scaffold_config', arguments: { directory: 'does-not-exist' } },
      }),
    );
    const missingDirResp = JSON.parse(missingDirRaw!) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    expect(missingDirResp.result.isError).toBe(true);
    expect(missingDirResp.result.content[0]!.text).toContain('does-not-exist');
  });
});

describe('CLI bin and stdio end-to-end', () => {
  it('exposes package.json bin and prints --help, --version, and invalid-flag errors', () => {
    expect(manifest.bin['code-inventory-mcp']).toBe('dist/bin.js');
    expect(existsSync(binPath)).toBe(true);

    const help = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8', timeout: 10000 });
    expect(help.status).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('Usage: code-inventory-mcp');
    expect(help.stdout).toContain('--root');
    expect(help.stdout).toContain('--watch');

    const version = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf8', timeout: 10000 });
    expect(version.status).toBe(0);
    expect(version.stderr).toBe('');
    expect(version.stdout.trim()).toBe(manifest.version);

    const badFlag = spawnSync(process.execPath, [binPath, '--bogus'], { encoding: 'utf8', timeout: 10000 });
    expect(badFlag.status).toBe(1);
    expect(badFlag.stderr).toContain('Error:');
  });

  it('serves JSON-RPC tools over stdio and exits cleanly with code 0 on stdin close', async () => {
    const projectDir = makeTempProject();
    const child = spawn(process.execPath, ['--max-old-space-size=2048', binPath, '--root', projectDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const requests = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'scan_summary', arguments: {} },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'symbol_usages', arguments: { symbol: 'normalize' } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'scaffold_config', arguments: {} },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'check_boundaries',
          arguments: {
            rules: [{ name: 'no-ui-in-domain', from: ['src/domain/**'], disallow: ['src/ui/**'] }],
          },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'module_cycles', arguments: {} },
      }),
    ];

    child.stdin.end(requests.join('\n') + '\n');

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.on('error', rejectExit);
      child.on('close', (code) => resolveExit(code));
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');

    const lines = stdout.trim().split('\n');
    expect(lines).toHaveLength(7);
    const messages = lines.map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    expect(messages.map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);

    expect(messages[0]?.result).toMatchObject({
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'code-inventory-mcp', version: manifest.version },
    });

    const tools = messages[1]?.result.tools as { name: string; inputSchema: { type: string; properties?: object } }[];
    expect(tools).toHaveLength(16);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.properties).toBeDefined();
    }

    const summaryData = JSON.parse((messages[2]?.result.content as { text: string }[])[0]!.text) as {
      analyzedFiles: number;
      completeness: string;
    };
    expect(summaryData.analyzedFiles).toBe(6);
    expect(summaryData.completeness).toBe('complete');

    const usageData = JSON.parse((messages[3]?.result.content as { text: string }[])[0]!.text) as {
      symbol: { name: string; location: string };
      counts: { directCallSites: number };
      total: number;
      returned: number;
    };
    expect(usageData.symbol.name).toBe('normalize');
    expect(usageData.symbol.location).toMatch(/^src\/math\.ts:\d+:\d+$/);
    expect(usageData.counts.directCallSites).toBe(1);
    expect(usageData.total).toBeGreaterThanOrEqual(1);
    expect(usageData.returned).toBe(usageData.total);

    const scaffoldData = JSON.parse((messages[4]?.result.content as { text: string }[])[0]!.text) as {
      config: { packageEntries?: boolean };
    };
    expect(scaffoldData.config.packageEntries).toBe(true);

    const boundaryData = JSON.parse((messages[5]?.result.content as { text: string }[])[0]!.text) as {
      violations: { rule: string; from: string; to: string }[];
    };
    expect(boundaryData.violations).toHaveLength(1);
    expect(boundaryData.violations[0]).toMatchObject({
      rule: 'no-ui-in-domain',
      from: 'src/domain/order.ts',
      to: 'src/ui/view.ts',
    });

    const cyclesData = JSON.parse((messages[6]?.result.content as { text: string }[])[0]!.text) as {
      cycles: { files: string[] }[];
    };
    expect(cyclesData.cycles).toHaveLength(1);
    expect(cyclesData.cycles[0]?.files).toEqual(['src/cycle-a.ts', 'src/cycle-b.ts']);
  });

  async function startWatchingServerAfterScan(projectDir: string) {
    const child = spawn(process.execPath, ['--max-old-space-size=2048', binPath, '--root', projectDir, '--watch'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    });

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
      child.once('error', rejectExit);
      child.once('close', (code) => resolveExit(code));
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      let stdoutBuf = '';
      child.stdout.setEncoding('utf8');
      const onError = (error: Error): void => {
        rejectReady(error);
      };
      const onClose = (code: number | null): void => {
        rejectReady(new Error(`MCP server exited before responding (code ${String(code)}): ${stderr}`));
      };
      const onData = (chunk: string): void => {
        stdoutBuf += chunk;
        if (stdoutBuf.includes('\n')) {
          child.off('error', onError);
          child.off('close', onClose);
          child.stdout.off('data', onData);
          resolveReady();
        }
      };
      child.once('error', onError);
      child.once('close', onClose);
      child.stdout.on('data', onData);
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'scan_summary', arguments: {} },
        }) + '\n',
      );
    });

    return {
      child,
      waitForExit: async () => ({
        exitCode: await exitPromise,
        stderr,
      }),
    };
  }

  it('exits cleanly on stdin close while watching after a scan', async () => {
    const projectDir = makeTempProject();
    const { child, waitForExit } = await startWatchingServerAfterScan(projectDir);

    child.stdin.end();

    const { exitCode, stderr } = await waitForExit();
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
  });

  // Windows does not support POSIX SIGTERM handlers; child.kill('SIGTERM') terminates with exitCode === null.
  it.skipIf(process.platform === 'win32')('exits cleanly on SIGTERM while watching after a scan', async () => {
    const projectDir = makeTempProject();
    const { child, waitForExit } = await startWatchingServerAfterScan(projectDir);

    child.kill('SIGTERM');

    const { exitCode, stderr } = await waitForExit();
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
  });
});

describe('server.json MCP Registry manifest', () => {
  it('matches MCP Registry 2025-12-11 structure and stays in sync with package.json', () => {
    const rawServerJson = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../server.json'), 'utf8'),
    ) as typeof serverManifest;

    const schema = {
      type: 'object',
      required: ['$schema', 'name', 'title', 'description', 'repository', 'version', 'websiteUrl', 'packages'],
      additionalProperties: false,
      properties: {
        $schema: { const: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json' },
        name: { type: 'string', pattern: '^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$' },
        title: { type: 'string', minLength: 1 },
        description: { type: 'string', minLength: 1, maxLength: 100 },
        repository: {
          type: 'object',
          required: ['url', 'source'],
          additionalProperties: false,
          properties: {
            url: { type: 'string', pattern: '^https://' },
            source: { const: 'github' },
          },
        },
        version: { type: 'string', minLength: 1 },
        websiteUrl: { type: 'string', pattern: '^https://' },
        packages: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['registryType', 'registryBaseUrl', 'identifier', 'version', 'transport', 'packageArguments'],
            additionalProperties: false,
            properties: {
              registryType: { const: 'npm' },
              registryBaseUrl: { const: 'https://registry.npmjs.org' },
              identifier: { type: 'string', minLength: 1 },
              version: { type: 'string', minLength: 1 },
              transport: {
                type: 'object',
                required: ['type'],
                additionalProperties: false,
                properties: {
                  type: { const: 'stdio' },
                },
              },
              packageArguments: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  required: ['type', 'name', 'description', 'format', 'isRequired'],
                  additionalProperties: false,
                  properties: {
                    type: { const: 'named' },
                    name: { type: 'string', pattern: '^--' },
                    description: { type: 'string', minLength: 1 },
                    format: { enum: ['string', 'number', 'boolean', 'filepath'] },
                    valueHint: { type: 'string', minLength: 1 },
                    isRequired: { type: 'boolean' },
                  },
                },
              },
            },
          },
        },
      },
    };

    const ajv = new Ajv({ allErrors: true });
    const validate = ajv.compile(schema);
    const valid = validate(rawServerJson);
    expect(validate.errors).toBeNull();
    expect(valid).toBe(true);

    expect(rawServerJson.name).toBe(manifest.mcpName);
    expect(rawServerJson.version).toBe(manifest.version);
    expect(rawServerJson.packages[0]?.identifier).toBe(manifest.name);
    expect(rawServerJson.packages[0]?.version).toBe(manifest.version);

    const argNames = rawServerJson.packages[0]?.packageArguments.map((arg) => arg.name);
    expect(argNames).toEqual(['--root', '--watch', '--skip-typecheck', '--config', '--no-config']);
  });
});
