#!/usr/bin/env node
import { runCli } from '../src/cli.js';

runCli(process.argv.slice(2), process).then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`cc-startup: ${error && error.message ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
