#!/usr/bin/env node
import { main } from './index.js';

process.exit(await main(process.argv.slice(2)));
