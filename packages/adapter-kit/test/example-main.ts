// The entry point of the sample service in the guide "Write a chat service adapter".
// The typecheck checks this file. No test runs it, because it connects to a real platform.
import type { ChatClient } from './example-adapter.js';
import { ExampleAdapter } from './example-adapter.js';

declare const client: ChatClient;

// #region main
// The kit reads ZELKOVA_URL and ZELKOVA_ADAPTER_CREDENTIAL.
const adapter = new ExampleAdapter(client);
process.on('SIGTERM', () => void adapter.stop());
// Do not catch the error of run(). After a 401, Node.js then exits with a non-zero code.
await adapter.run();
// #endregion main
