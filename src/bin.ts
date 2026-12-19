#!/usr/bin/env node
import manifest from '../package.json' with { type: 'json' };
import { formatHelp, parseArgs, runStdioServer } from './index.ts';

function main(): void {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }

  if (parsed.help) {
    process.stdout.write(formatHelp());
    return;
  }

  if (parsed.version) {
    process.stdout.write(`${manifest.version}\n`);
    return;
  }

  runStdioServer(parsed.options);
}

main();
