#!/usr/bin/env node
// The command `zelkova-slack`. It reads SLACK_BOT_TOKEN, SLACK_APP_TOKEN,
// SLACK_AUTO_LINK_BY_EMAIL, ZELKOVA_URL and ZELKOVA_ADAPTER_CREDENTIAL.
import { SlackAdapter } from './adapter.js';

// #region main
const adapter = new SlackAdapter();
process.on('SIGTERM', () => void adapter.stop());
process.on('SIGINT', () => void adapter.stop());
// Do not catch the error of run(). After a 401, Node.js then exits with a non-zero code.
await adapter.run();
// #endregion main
