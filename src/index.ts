import { resolve } from 'node:path';
import { parseArgs as parseNodeArgs } from 'node:util';
import { createMcpServer, scaffoldConfig } from 'code-inventory';
import type { McpServer, McpServerOptions, ProjectConfig, ScaffoldConfigResult, ScanOptions } from 'code-inventory';
import manifest from '../package.json' with { type: 'json' };

export type { McpServer, McpServerOptions, ProjectConfig, ScaffoldConfigResult, ScanOptions };

export interface ParsedArgs {
  help: boolean;
  version: boolean;
  options: McpServerOptions;
}

type JsonRpcId = string | number | null;

const SCAFFOLD_CONFIG_TOOL = {
  name: 'scaffold_config',
  description:
    'Inspect manifests and project files without executing code to generate a recommended code-inventory.json configuration and human-readable detection reasons.',
  inputSchema: {
    type: 'object',
    properties: {
      directory: {
        type: 'string',
        description: 'Directory to inspect (defaults to the server root directory).',
      },
    },
  },
  annotations: { readOnlyHint: true as const },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || typeof value === 'number' || value === null;
}

function serializeResult(id: JsonRpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function serializeError(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

function validateNonEmptyValues(flag: string, values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  for (const value of values) {
    if (value.trim() === '') {
      throw new Error(`--${flag} must not be empty.`);
    }
  }
  return [...values];
}

/** Return the CLI usage and option reference for `code-inventory-mcp`. */
export function formatHelp(): string {
  return (
    `Usage: code-inventory-mcp [directory] [options]\n\n` +
    `Start a read-only Model Context Protocol (MCP) server over stdio for static\n` +
    `JavaScript, TypeScript, Vue, Svelte, and Astro code analysis.\n\n` +
    `Options:\n` +
    `  --root <path>        Root directory to analyze (defaults to $CLAUDE_PROJECT_DIR or cwd)\n` +
    `  --config <file>      Path to a code-inventory.json configuration file\n` +
    `  --no-config          Ignore code-inventory.json files instead of auto-discovering them\n` +
    `  --project <file>     TypeScript project config (tsconfig.json); repeatable\n` +
    `  --exclude <glob>     Root-relative glob to exclude from analysis; repeatable\n` +
    `  --test <glob>        Root-relative glob classified as test scope; repeatable\n` +
    `  --tooling <glob>     Root-relative glob classified as tooling scope; repeatable\n` +
    `  --production <glob>  Root-relative glob classified as production scope; repeatable\n` +
    `  --skip-typecheck     Skip semantic typechecking for faster scans on large repositories\n` +
    `  --watch              Watch analyzed directories and refresh snapshots after edits\n` +
    `  -v, --version        Print version and exit\n` +
    `  -h, --help           Show this help message and exit\n`
  );
}

/** Parse CLI arguments and environment variables into MCP server options. */
export function parseArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedArgs {
  const { values, positionals } = parseNodeArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      root: { type: 'string' },
      config: { type: 'string' },
      'no-config': { type: 'boolean' },
      project: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
      test: { type: 'string', multiple: true },
      tooling: { type: 'string', multiple: true },
      production: { type: 'string', multiple: true },
      'skip-typecheck': { type: 'boolean' },
      watch: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });

  const envRoot = env.CLAUDE_PROJECT_DIR?.trim();
  const defaultRoot = resolve(envRoot && envRoot.length > 0 ? envRoot : process.cwd());

  if (values.help || values.version) {
    return {
      help: Boolean(values.help),
      version: Boolean(values.version),
      options: { directory: defaultRoot },
    };
  }

  if (positionals.length > 1) {
    throw new Error('Provide at most one directory.');
  }
  if (values.root !== undefined && positionals.length > 0) {
    throw new Error('Cannot combine --root with a positional directory.');
  }
  if (values.root !== undefined && values.root.trim() === '') {
    throw new Error('--root must not be empty.');
  }
  if (positionals[0] !== undefined && positionals[0].trim() === '') {
    throw new Error('Directory path must not be empty.');
  }
  if (values.config !== undefined && values['no-config']) {
    throw new Error('--config cannot be combined with --no-config.');
  }
  if (values.config !== undefined && values.config.trim() === '') {
    throw new Error('--config must not be empty.');
  }

  const projects = validateNonEmptyValues('project', values.project);
  const exclude = validateNonEmptyValues('exclude', values.exclude);
  const test = validateNonEmptyValues('test', values.test);
  const tooling = validateNonEmptyValues('tooling', values.tooling);
  const production = validateNonEmptyValues('production', values.production);

  const rawRoot =
    values.root !== undefined ? values.root.trim() : positionals[0] !== undefined ? positionals[0].trim() : defaultRoot;
  const directory = resolve(rawRoot);

  const scanOptions: ScanOptions = {};
  if (projects !== undefined) scanOptions.projects = projects;
  if (exclude !== undefined) scanOptions.exclude = exclude;
  if (test !== undefined || tooling !== undefined || production !== undefined) {
    scanOptions.scopes = {
      ...(test !== undefined ? { test } : {}),
      ...(tooling !== undefined ? { tooling } : {}),
      ...(production !== undefined ? { production } : {}),
    };
  }
  if (values['skip-typecheck']) scanOptions.skipTypecheck = true;

  const options: McpServerOptions = {
    directory,
    ...(values.config !== undefined ? { configPath: values.config.trim() } : {}),
    ...(values['no-config'] ? { noConfig: true } : {}),
    ...(values.watch ? { watch: true } : {}),
    ...(Object.keys(scanOptions).length > 0 ? { scanOptions } : {}),
  };

  return {
    help: false,
    version: false,
    options,
  };
}

/**
 * Create a read-only MCP JSON-RPC 2.0 server wrapping `code-inventory` with `scaffold_config`.
 * Always call `close()` (or use `using`) to dispose incremental scanners and file watchers.
 */
export function createCodeInventoryMcpServer(options: McpServerOptions = {}): McpServer {
  const defaultRoot = resolve(options.directory ?? '.');
  const inner = createMcpServer({
    ...options,
    directory: defaultRoot,
  });

  function handleMessage(rawLine: string): string | null {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return null;

    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return inner.handleMessage(rawLine);
    }

    if (!isRecord(message)) {
      return inner.handleMessage(rawLine);
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    if (!hasId || !isValidId(message.id) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return inner.handleMessage(rawLine);
    }

    const id = message.id;
    const params = message.params;
    if (params !== undefined && !isRecord(params)) {
      return inner.handleMessage(rawLine);
    }

    if (message.method === 'initialize') {
      const response = inner.handleMessage(rawLine);
      if (response === null) return null;
      const parsed: unknown = JSON.parse(response);
      if (isRecord(parsed) && isRecord(parsed.result) && isRecord(parsed.result.serverInfo)) {
        parsed.result.serverInfo = {
          name: manifest.name,
          version: manifest.version,
        };
        return JSON.stringify(parsed);
      }
      return response;
    }

    if (message.method === 'tools/list') {
      const response = inner.handleMessage(rawLine);
      if (response === null) return null;
      const parsed: unknown = JSON.parse(response);
      if (isRecord(parsed) && isRecord(parsed.result) && Array.isArray(parsed.result.tools)) {
        const hasScaffold = parsed.result.tools.some((tool) => isRecord(tool) && tool.name === 'scaffold_config');
        if (!hasScaffold) {
          parsed.result.tools = [...parsed.result.tools, SCAFFOLD_CONFIG_TOOL];
        }
        return JSON.stringify(parsed);
      }
      return response;
    }

    if (message.method === 'tools/call' && isRecord(params) && params.name === 'scaffold_config') {
      if (params.arguments !== undefined && !isRecord(params.arguments)) {
        return serializeError(id, -32602, 'Invalid params: "arguments" must be an object.');
      }
      const toolArgs = params.arguments ?? {};
      try {
        const dirArg = toolArgs.directory;
        if (dirArg !== undefined && typeof dirArg !== 'string') {
          throw new Error('Invalid argument "directory": expected a string.');
        }
        const targetDir = dirArg !== undefined ? resolve(defaultRoot, dirArg) : defaultRoot;
        const result = scaffoldConfig(targetDir);
        return serializeResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        });
      } catch (error) {
        return serializeResult(id, {
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        });
      }
    }

    return inner.handleMessage(rawLine);
  }

  function close(): void {
    inner.close();
  }

  return {
    handleMessage,
    close,
    [Symbol.dispose](): void {
      close();
    },
  };
}

/** Attach the MCP server to stdio using newline-delimited JSON-RPC 2.0 with clean signal shutdown. */
export function runStdioServer(options: McpServerOptions = {}): McpServer {
  const server = createCodeInventoryMcpServer(options);
  let buffer = '';
  let closed = false;

  const shutdown = (): void => {
    if (closed) return;
    closed = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('exit', onExit);
    server.close();
  };

  const onSignal = (): void => {
    shutdown();
    process.stdin.pause();
    process.stdin.destroy();
    process.exitCode = 0;
  };

  const onExit = (): void => {
    server.close();
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('exit', onExit);

  const emit = (line: string): void => {
    const response = server.handleMessage(line);
    if (response !== null) {
      process.stdout.write(response + '\n');
    }
  };

  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') {
      shutdown();
      return;
    }
    throw error;
  });

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
      buffer = buffer.slice(newlineIndex + 1);
      emit(line);
      newlineIndex = buffer.indexOf('\n');
    }
  });
  process.stdin.on('end', () => {
    const trailing = buffer.replace(/\r$/, '');
    if (trailing.trim().length > 0) {
      emit(trailing);
    }
    shutdown();
  });
  process.stdin.on('close', () => {
    shutdown();
  });
  process.stdin.resume();

  return server;
}
