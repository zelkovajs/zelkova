import { defineConfig } from '@zelkovajs/core';

// The configuration of a deployed instance. Set ZELKOVA_CONFIG=zelkova.deploy.config.ts,
// and the instance reads this file in place of zelkova.config.ts. The deploy guide of
// the documentation website shows this file.
export default defineConfig({
  server: { publicUrl: 'https://zelkova.example.com' },
  // The OpenTelemetry collector that receives the metrics. Without it, the instance exports no metrics.
  telemetry: { otlpEndpoint: 'http://otel-collector:4318', interval: '30s' },
  app: {
    // The limit of the whole shutdown after SIGTERM or SIGINT.
    shutdownTimeout: '60s',
    crm: { host: 'crm-db.internal', port: 5432, database: 'crm', user: 'crm_reader' },
    model: 'claude-sonnet-5-5',
    privateModel: { baseUrl: 'http://ollama.internal:11434/v1', model: 'llama3.1' },
    // The NAS mount that holds the saved reports.
    reports: { mount: '/mnt/reports' },
  },
});
