import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createIdGenerator, systemClock } from '../src/contracts/index.js';
import type { RequestId } from '../src/contracts/index.js';

import {
  LlmClient,
  METRIC_NAMES,
  Workflow,
  Zelkova,
  ZelkovaError,
  ZelkovaModule,
  loadConfig,
  metricsUrl,
} from '../src/index.js';
import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import type { StartedApplication, WorkflowContext } from '../src/index.js';
import type { ConfigurableModel, ModelConfig, ModelResponse } from '@zelkovajs/adapter-kit/contracts';
import { startTelemetry } from '../src/telemetry.js';
import { BASE_CONFIG, CrmContext, adapters, configFile, migrated, newDatabase, newProject, testOptions, tools } from './support/app.js';
import type { Database, Project, TestEngine } from './support/app.js';

const ids = createIdGenerator(systemClock);

/** One OTLP attribute in the JSON encoding. */
interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string | number; doubleValue?: number };
}
interface OtlpPoint {
  attributes?: OtlpAttribute[];
  asInt?: string | number;
  asDouble?: number;
  count?: string | number;
}
interface OtlpMetric {
  name: string;
  sum?: { dataPoints: OtlpPoint[] };
  gauge?: { dataPoints: OtlpPoint[] };
  histogram?: { dataPoints: OtlpPoint[] };
}
interface OtlpRequest {
  resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: OtlpMetric[] }> }>;
}

/** A fake collector: a local HTTP server that keeps the body and the headers of each OTLP request. */
interface Collector {
  endpoint: string;
  paths: string[];
  headers: IncomingHttpHeaders[];
  requests: OtlpRequest[];
  bodies: string[];
  close(): Promise<void>;
}

async function newCollector(): Promise<Collector> {
  const paths: string[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const requests: OtlpRequest[] = [];
  const bodies: string[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      paths.push(request.url ?? '');
      headers.push(request.headers);
      bodies.push(body);
      requests.push(JSON.parse(body) as OtlpRequest);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    paths,
    headers,
    requests,
    bodies,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Each metric of each request, in arrival order. */
function metricsOf(collector: Collector): OtlpMetric[] {
  return collector.requests.flatMap((r) => r.resourceMetrics.flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics)));
}

function points(metric: OtlpMetric): OtlpPoint[] {
  return metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? metric.histogram?.dataPoints ?? [];
}

function labels(point: OtlpPoint): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const { key, value } of point.attributes ?? []) out[key] = value.stringValue ?? Number(value.intValue ?? value.doubleValue);
  return out;
}

function valueOf(point: OtlpPoint): number {
  return Number(point.asInt ?? point.asDouble ?? point.count);
}

/** The value of the last point of the metric `name` whose labels contain `match`. */
function last(collector: Collector, name: string, match: Record<string, string | number> = {}): number | undefined {
  let found: number | undefined;
  for (const metric of metricsOf(collector).filter((m) => m.name === name)) {
    for (const point of points(metric)) {
      const got = labels(point);
      if (Object.entries(match).every(([key, value]) => got[key] === value)) found = valueOf(point);
    }
  }
  return found;
}

interface ScriptedConfig extends ModelConfig {
  calls: number;
}

@ModelAdapterKind({ kind: 'scripted' })
class ScriptedModel {
  declare static configure: ConfigurableModel<ScriptedConfig>['configure'];
  readonly capabilities = { tools: false, structuredOutput: false, contextTokens: 100_000 };
  constructor(readonly config: ScriptedConfig) {}
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async complete(): Promise<ModelResponse> {
    this.config.calls += 1;
    return { content: [{ type: 'text', text: 'The draft.' }], stopReason: 'end', usage: { inputTokens: 1_000, outputTokens: 500 } };
  }
}

let loads = 0;

@Workflow({ name: 'drafter', description: 'Loads and drafts.', input: z.object({}), version: 1, permissions: ['reports:run', 'model:default'] })
class Drafter {
  constructor(private readonly llm: LlmClient) {}
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    await ctx.step('load', async () => {
      loads += 1;
      if (loads === 1) throw new ZelkovaError('source_unavailable', 'The CRM is down.');
      return { rows: 3 };
    });
    const draft = await this.llm.generate('draft', { instructions: 'Draft the report.', input: {} });
    return { text: draft.text };
  }
}

const model = { calls: 0, price: { inputPerMTok: 3, outputPerMTok: 15 } };

@ZelkovaModule({
  workflows: [Drafter],
  tools,
  roles: { analyst: ['reports:run', 'crm:read', 'model:default'] },
  contexts: [CrmContext],
  adapters,
  models: { default: ScriptedModel.configure(model) },
})
class TelemetryModule {}

let db: Database;
let collector: Collector;
const projects: Project[] = [];
const apps: StartedApplication[] = [];
const HOOK_TIMEOUT_MS = 30_000;

beforeEach(async () => {
  db = await newDatabase();
  collector = await newCollector();
  loads = 0;
}, HOOK_TIMEOUT_MS);

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const made of projects.splice(0)) await made.remove();
  await collector.close();
  await db.close();
}, HOOK_TIMEOUT_MS);

/** Starts the application with the configuration, and runs one `drafter` run to its end. */
async function startAndRun(config: Record<string, unknown>): Promise<{ app: StartedApplication; runId: string; accountId: string }> {
  const made = await newProject({ 'zelkova.config.ts': configFile(config) });
  projects.push(made);
  await migrated(db, made.dir);
  const engine: TestEngine = { memory: null, maxRunning: null };
  // `ZELKOVA_DEV` allows the model, as under `zelkova dev`.
  const app = await Zelkova.create(TelemetryModule, testOptions(db, made.dir, { ZELKOVA_DEV: '1' }, engine));
  apps.push(app);
  await app.start();
  const modules = app.modules()!;

  const alice = ids('acc');
  await db.pg.query(
    `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', 'Alice', 'alice@example.com', 'active', 'member')`,
    [alice],
  );
  await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [alice]);
  const caller = { accountId: alice, accountKind: 'person' as const, via: { kind: 'session' as const } };
  const { run } = await modules.access.scope(() =>
    modules.runtime.router.submit({
      requestId: ids('req') as RequestId,
      receivedAt: new Date().toISOString(),
      trigger: 'api',
      caller,
      workflow: 'drafter',
      input: {},
    }),
  );
  await engine.memory!.idle();
  const view = await modules.access.scope(() => modules.runtime.runs.get(caller, run.id));
  expect(view.status).toBe('succeeded');
  const ready = await modules.server.fastify.inject({ method: 'GET', url: '/readyz' });
  expect(ready.statusCode).toBe(200);
  return { app, runId: run.id, accountId: alice };
}

// The run retries one step. So the step backoff must be short.
const RUN_CONFIG = { runtime: { defaultRetry: { initial: '1ms', max: '1ms' } } };

describe('the metrics', () => {
  it('done means 1: a fake collector receives each listed metric every interval, and the labels hold no ID', async () => {
    const { app, runId, accountId } = await startAndRun({
      ...BASE_CONFIG,
      ...RUN_CONFIG,
      // A buffer of one entry drops entries, for `zelkova.logs.dropped`.
      logs: { bufferMax: 1, flushInterval: '1h' },
      telemetry: { otlpEndpoint: collector.endpoint, interval: '100ms' },
    });

    // The periodic exports arrive while the instance runs.
    const all = Object.values(METRIC_NAMES);
    await vi.waitFor(
      () => {
        const names = new Set(metricsOf(collector).map((metric) => metric.name));
        expect([...names].sort()).toEqual([...all].sort());
        expect(last(collector, METRIC_NAMES.httpRequests, { route: '/readyz' })).toBe(1);
      },
      { timeout: 5_000, interval: 50 },
    );
    expect(collector.paths.every((path) => path === '/v1/metrics')).toBe(true);

    expect(last(collector, METRIC_NAMES.runs, { status: 'queued' })).toBe(0);
    expect(last(collector, METRIC_NAMES.runs, { status: 'running' })).toBe(0);
    expect(last(collector, METRIC_NAMES.queueOldest)).toBe(0);
    expect(last(collector, METRIC_NAMES.runsFinished, { outcome: 'succeeded' })).toBe(1);
    expect(last(collector, METRIC_NAMES.runsFinished, { outcome: 'failed' })).toBe(0);
    expect(last(collector, METRIC_NAMES.stepRetries, { workflow: 'drafter' })).toBe(1);
    expect(last(collector, METRIC_NAMES.modelTokens, { model: 'default', type: 'input' })).toBe(1_000);
    expect(last(collector, METRIC_NAMES.modelTokens, { model: 'default', type: 'output' })).toBe(500);
    expect(last(collector, METRIC_NAMES.modelCost, { model: 'default' })).toBeCloseTo((1_000 * 3 + 500 * 15) / 1_000_000);
    expect(last(collector, METRIC_NAMES.adaptersAvailable, { adapter: 'crm-db', type: 'data' })).toBe(1);
    expect(last(collector, METRIC_NAMES.adaptersAvailable, { adapter: 'default', type: 'model' })).toBe(1);
    expect(last(collector, METRIC_NAMES.logsDropped)).toBeGreaterThan(0);

    // The stop exports the last values once, and then the exports end.
    await app.stop();
    const count = collector.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(collector.requests.length).toBe(count);

    const text = collector.bodies.join('\n');
    expect(text).not.toContain(runId);
    expect(text).not.toContain(accountId);
    expect(text).not.toMatch(/"(run|acc|req)_[0-9A-Z]{26}"/);
  });

  it('done means 2: without telemetry.otlpEndpoint, the instance exports nothing', async () => {
    const { app } = await startAndRun({ ...BASE_CONFIG, ...RUN_CONFIG, telemetry: { interval: '50ms' } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await app.stop();
    expect(collector.requests).toEqual([]);
  });
});

describe('the model metrics of a call that a fallback model answered (#752)', () => {
  it('adds the attribute served_by to the cost and the tokens, and keeps the labels of a plain call', async () => {
    const telemetry = startTelemetry({
      settings: { otlpEndpoint: collector.endpoint, interval: '1h' },
      instanceId: 'test-instance',
      version: '0.0.0',
      workflows: [],
      models: [],
      sources: { runGauges: () => null, adapters: () => [] },
      out: () => {},
    });
    telemetry.metrics.modelCalled('default', { inputTokens: 200, outputTokens: 10, costUsd: 0.5, servedBy: 'claude-opus-4-8' });
    telemetry.metrics.modelCalled('default', { inputTokens: 7, outputTokens: 3, costUsd: 0.25 });
    // The stop exports the values once.
    await telemetry.stop();

    expect(last(collector, METRIC_NAMES.modelCost, { model: 'default', served_by: 'claude-opus-4-8' })).toBe(0.5);
    expect(last(collector, METRIC_NAMES.modelTokens, { model: 'default', served_by: 'claude-opus-4-8', type: 'input' })).toBe(200);
    expect(last(collector, METRIC_NAMES.modelTokens, { model: 'default', served_by: 'claude-opus-4-8', type: 'output' })).toBe(10);
    const plain = metricsOf(collector)
      .filter((metric) => metric.name === METRIC_NAMES.modelTokens)
      .flatMap(points)
      .map(labels)
      .filter((got) => !('served_by' in got));
    expect(plain).toEqual([{ model: 'default', type: 'input' }, { model: 'default', type: 'output' }]);
  });
});

describe('the collector headers', () => {
  // The exporter reads the variables once, when `startTelemetry` constructs it. So
  // each test sets them before the start, and the hook restores the environment.
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function exportOnce(): Promise<void> {
    const telemetry = startTelemetry({
      settings: { otlpEndpoint: collector.endpoint, interval: '1h' },
      instanceId: 'test-instance',
      version: '0.0.0',
      workflows: [],
      models: [],
      sources: { runGauges: () => null, adapters: () => [] },
      out: () => {},
    });
    // The stop exports the values once.
    await telemetry.stop();
  }

  it('the collector receives the headers of OTEL_EXPORTER_OTLP_HEADERS', async () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'authorization=Bearer%20collector-token,x-tenant=ops');
    vi.stubEnv('OTEL_EXPORTER_OTLP_METRICS_HEADERS', '');
    await exportOnce();
    expect(collector.headers.length).toBeGreaterThan(0);
    for (const headers of collector.headers) {
      expect(headers.authorization).toBe('Bearer collector-token');
      expect(headers['x-tenant']).toBe('ops');
    }
  });

  it('gives OTEL_EXPORTER_OTLP_METRICS_HEADERS the priority for a header that both variables set', async () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'authorization=general,x-tenant=ops');
    vi.stubEnv('OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'authorization=metrics');
    await exportOnce();
    expect(collector.headers.length).toBeGreaterThan(0);
    expect(collector.headers[0]!.authorization).toBe('metrics');
    expect(collector.headers[0]!['x-tenant']).toBe('ops');
  });
});

describe('the telemetry settings', () => {
  it('gives telemetry.interval the default 30s and no endpoint', async () => {
    const made = await newProject({ 'zelkova.config.ts': configFile(BASE_CONFIG) });
    projects.push(made);
    const config = await loadConfig({ cwd: made.dir, env: {} });
    expect(config.get('telemetry.interval')).toBe('30s');
    expect(config.get('telemetry.otlpEndpoint')).toBeUndefined();
  });

  it('takes the endpoint from a ZELKOVA__ variable', async () => {
    const made = await newProject({ 'zelkova.config.ts': configFile(BASE_CONFIG) });
    projects.push(made);
    const config = await loadConfig({ cwd: made.dir, env: { ZELKOVA__TELEMETRY__OTLP_ENDPOINT: 'http://collector:4318' } });
    expect(config.get('telemetry.otlpEndpoint')).toBe('http://collector:4318');
  });

  it('refuses an interval of 0s, an endpoint that is not an http URL, and an unknown key', async () => {
    const made = await newProject({
      'zelkova.config.ts': configFile({ ...BASE_CONFIG, telemetry: { otlpEndpoint: 'collector:4318', interval: '0s', tracing: true } }),
    });
    projects.push(made);
    const error = await loadConfig({ cwd: made.dir, env: {} }).then(
      () => undefined,
      (e: unknown) => e as { problems: string[] },
    );
    expect(error?.problems).toEqual(
      expect.arrayContaining([
        'The setting telemetry.tracing is not known. Check the name for a typo.',
        'The setting telemetry.otlpEndpoint is not valid: Use an http or https URL.',
        'The setting telemetry.interval is not valid: Use a duration longer than 0ms.',
      ]),
    );
  });

  it('sends the metrics to <otlpEndpoint>/v1/metrics', () => {
    expect(metricsUrl('http://collector:4318')).toBe('http://collector:4318/v1/metrics');
    expect(metricsUrl('http://collector:4318/')).toBe('http://collector:4318/v1/metrics');
    expect(metricsUrl('https://otel.example.com/prefix')).toBe('https://otel.example.com/prefix/v1/metrics');
    expect(metricsUrl('http://collector:4318/v1/metrics')).toBe('http://collector:4318/v1/metrics');
  });
});
