#!/usr/bin/env node
// SCI Companion command-line interface. Run `sci-companion help` for the list of commands.
import { main } from './main.js';

process.exitCode = await main(process.argv.slice(2));
