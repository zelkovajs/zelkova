import { fileURLToPath } from 'node:url';

import { defineConfig } from '@zelkovajs/core';

// A variable can override each value, for example ZELKOVA__APP__CRM__HOST.
export default defineConfig({
  server: { publicUrl: 'http://localhost:8080' },
  app: {
    // The PostgreSQL database that holds the sales table of sql/sales.sql.
    crm: { host: 'localhost', port: 5432, database: 'crm', user: 'crm_reader' },
    // The model ID of the vendor.
    model: 'claude-sonnet-5-5',
    // The self-hosted model: the OpenAI-compatible API of a runtime such as Ollama.
    privateModel: { baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' },
    // The directory of the saved reports, with the file system adapter. The path must be
    // absolute, so it starts at this file. The directory must exist.
    reports: { mount: fileURLToPath(new URL('.zelkova/reports/', import.meta.url)) },
  },
});
