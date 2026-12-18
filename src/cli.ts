#!/usr/bin/env node
import { exec } from './commands.js';
import { consoleHost } from './host.js';
import { redact, clean } from './util.js';

async function main() {
  const argv = process.argv.slice(2);
  const tty = process.stdin.isTTY && process.stdout.isTTY;
  const live = !argv.length || argv[0] === 'benchmark' || (argv[0] === 'agent' && argv[1] === 'run');
  if (tty && live && !argv.some(a => ['--plain','--json','--help','-h'].includes(a))) {
    const { runShell } = await import('./shell.js');
    return runShell(argv.length ? argv : undefined);
  }
  await exec(argv, consoleHost(argv.includes('--json')));
}
main().catch(e => { console.error(`error: ${redact(clean(e.message))}`); process.exitCode = 1; });
