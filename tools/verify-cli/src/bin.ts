#!/usr/bin/env node
// Executable entry. Built to dist/bin.js; @igaro/core resolves to its compiled dist by default (ADR 0043).
import { main } from './cli.js';

process.exitCode = await main(process.argv.slice(2), {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
});
