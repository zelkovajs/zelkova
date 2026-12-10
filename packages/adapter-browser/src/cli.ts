#!/usr/bin/env node
import { main } from './login.js';

process.exitCode = await main(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  in: process.stdin,
});
