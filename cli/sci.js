#!/usr/bin/env node
// SCI Companion command-line interface. Run `sci-companion help` for the list of commands.
import { main } from './main.js';

// Piping into `head` and similar closes stdout early: that's not an error.
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw e;
});

process.exitCode = await main(process.argv.slice(2));
