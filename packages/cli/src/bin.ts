#!/usr/bin/env node
import { main } from './index.js';

const code = await main(process.argv.slice(2));
// `start` returns null while the application runs. Its own signal handlers end the process.
if (code !== null) process.exit(code);
