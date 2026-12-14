import type { Attributes } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import type { PushMetricExporter } from '@opentelemetry/sdk-metrics';

import { noMetrics, positiveDuration, writeLine } from './contracts/index.js';
import type { Duration, Metrics, OutputLine, RunOutcome } from './contracts/index.js';
import type { RunGauges } from './runtime/index.js';

// The metrics of SPECS.md, section "Application", part "Metrics". Only this file
// depends on the OpenTelemetry SDK. Each other module records into `Metrics` of the
// core contracts. Each label holds a workflow name, a model name, an adapter name, a
// route pattern or a status. No label holds an account ID, a run ID or organization data.

/** The `telemetry` section of `zelkova.config.ts`. */
export interface TelemetrySettingsInput {
  /**
   * The base URL of an OpenTelemetry collector, for example `http://collector:4318`.
   * The exporter sends OTLP over HTTP to `<otlpEndpoint>/v1/metrics`. Without it, the
   * instance exports no metrics. The exporter reads the collector headers, such as
   * an auth token, from `OTEL_EXPORTER_OTLP_HEADERS` and
   * `OTEL_EXPORTER_OTLP_METRICS_HEADERS`. No setting holds them, because a header
   * can hold a secret.
   */
  otlpEndpoint?: string;
  /** The time between two exports. */
  interval?: Duration;
}

export const TELEMETRY_SETTING_DEFAULTS = { interval: '30s' } as const;

/** The longest time of one export. A collector that does not answer cannot hold the shutdown longer. */
export const EXPORT_TIMEOUT_MAX_MS = 10_000;

/** The name of each metric. */
export const METRIC_NAMES = {
  runs: 'zelkova.runs',
  runsFinished: 'zelkova.runs.finished',
  queueOldest: 'zelkova.queue.oldest_seconds',
  stepRetries: 'zelkova.steps.retries',
  modelCost: 'zelkova.model.cost_usd',
  modelTokens: 'zelkova.model.tokens',
  adaptersAvailable: 'zelkova.adapters.available',
  logsDropped: 'zelkova.logs.dropped',
  httpRequests: 'zelkova.http.requests',
} as const;

/** One data, storage or model adapter, for `zelkova.adapters.available`. */
export interface AdapterAvailability {
  adapter: string;
  /** `data` for a data or storage adapter of access management, `model` for a model of the LLM provider. */
  type: 'data' | 'model';
  available: boolean;
}

/**
 * Where the gauges read their values at each export. Each function returns nothing
 * while its module has not started.
 */
export interface TelemetrySources {
  runGauges(): Promise<RunGauges> | null;
  adapters(): readonly AdapterAvailability[];
}

export interface TelemetryOptions {
  settings: TelemetrySettingsInput;
  /** The ID of this instance and the version of the application. They go into the resource, not into a label. */
  instanceId: string;
  version: string;
  /** The workflow names and the model names. Each counter starts at 0 for each of them. */
  workflows: readonly string[];
  models: readonly string[];
  sources: TelemetrySources;
  out: OutputLine;
  /** Replaces the OTLP exporter. For tests. */
  exporter?: PushMetricExporter;
}

/** The metrics of a running instance. */
export interface Telemetry {
  /** The modules record into it. Without `telemetry.otlpEndpoint`, it is `noMetrics`. */
  readonly metrics: Metrics;
  /** Exports the last values, then stops the exporter. */
  stop(): Promise<void>;
}

const OUTCOMES: readonly RunOutcome[] = ['succeeded', 'failed', 'cancelled'];
const UNFINISHED = ['queued', 'running', 'waiting'] as const;

/** The URL that receives the metrics: `<otlpEndpoint>/v1/metrics`. An endpoint that already ends with `/v1/metrics` stays as it is. */
export function metricsUrl(otlpEndpoint: string): string {
  const url = new URL(otlpEndpoint);
  if (!url.pathname.endsWith('/v1/metrics')) url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/metrics`;
  return url.toString();
}

/**
 * Starts the export of the metrics every `telemetry.interval`. Without
 * `telemetry.otlpEndpoint`, it starts nothing, and the modules record into `noMetrics`.
 * @throws {ZelkovaError} `invalid_input` if `telemetry.interval` is not a duration longer than 0ms.
 */
export function startTelemetry(options: TelemetryOptions): Telemetry {
  const { settings, out } = options;
  const endpoint = settings.otlpEndpoint;
  const intervalMs = positiveDuration('telemetry.interval', settings.interval ?? TELEMETRY_SETTING_DEFAULTS.interval);
  if (endpoint === undefined) return { metrics: noMetrics, stop: async () => {} };

  const exporter = reportFailures(options.exporter ?? new OTLPMetricExporter({ url: metricsUrl(endpoint) }), out);
  const reader = new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: intervalMs,
    exportTimeoutMillis: Math.min(intervalMs, EXPORT_TIMEOUT_MAX_MS),
  });
  const provider = new MeterProvider({
    resource: resourceFromAttributes({
      'service.name': 'zelkova',
      'service.version': options.version,
      'service.instance.id': options.instanceId,
    }),
    readers: [reader],
  });
  const meter = provider.getMeter('zelkova');

  const runs = meter.createObservableGauge(METRIC_NAMES.runs, { description: 'Runs that are queued, running and waiting, in all instances.' });
  const queueOldest = meter.createObservableGauge(METRIC_NAMES.queueOldest, { description: 'The age of the oldest queued run.', unit: 's' });
  const adaptersAvailable = meter.createObservableGauge(METRIC_NAMES.adaptersAvailable, {
    description: '1 if the adapter is available, else 0.',
  });
  const runsFinished = meter.createCounter(METRIC_NAMES.runsFinished, { description: 'Runs that this instance finished, by outcome.' });
  const stepRetries = meter.createCounter(METRIC_NAMES.stepRetries, { description: 'Step retries, by workflow.' });
  const modelCost = meter.createCounter(METRIC_NAMES.modelCost, { description: 'Model spend, by model.', unit: 'USD' });
  const modelTokens = meter.createCounter(METRIC_NAMES.modelTokens, { description: 'Model tokens, by model and type.', unit: '{token}' });
  const logsDropped = meter.createCounter(METRIC_NAMES.logsDropped, { description: 'Log entries that the logger dropped from a full buffer.' });
  const httpRequests = meter.createHistogram(METRIC_NAMES.httpRequests, {
    description: 'The duration of each answered request, by method, route pattern and status.',
    unit: 's',
  });

  // Each counter with a known set of labels starts at 0, so each export holds it.
  for (const outcome of OUTCOMES) runsFinished.add(0, { outcome });
  for (const workflow of new Set(options.workflows)) stepRetries.add(0, { workflow });
  for (const model of options.models) {
    modelCost.add(0, { model });
    modelTokens.add(0, { model, type: 'input' });
    modelTokens.add(0, { model, type: 'output' });
  }
  logsDropped.add(0);

  let gaugeFailed = false;
  meter.addBatchObservableCallback(
    async (result) => {
      const read = options.sources.runGauges();
      if (read === null) return;
      let gauges: RunGauges;
      try {
        gauges = await read;
      } catch (error) {
        // The store can be unreachable. The next export tries again, and the warning goes out once.
        if (!gaugeFailed) {
          writeLine(out, 'app', 'warn', 'The metrics cannot read the runs. The next export tries again.', { error: (error as Error).message });
        }
        gaugeFailed = true;
        return;
      }
      gaugeFailed = false;
      for (const status of UNFINISHED) result.observe(runs, gauges[status], { status });
      result.observe(queueOldest, gauges.oldestQueuedSeconds);
    },
    [runs, queueOldest],
  );
  adaptersAvailable.addCallback((result) => {
    for (const { adapter, type, available } of options.sources.adapters()) {
      result.observe(available ? 1 : 0, { adapter, type } satisfies Attributes);
    }
  });

  const metrics: Metrics = {
    runFinished: (outcome) => runsFinished.add(1, { outcome }),
    stepRetried: (workflow) => stepRetries.add(1, { workflow }),
    modelCalled(model, usage) {
      // A call that a fallback model answered also has the attribute `served_by` (#752).
      const labels: Attributes = usage.servedBy !== undefined ? { model, served_by: usage.servedBy } : { model };
      modelCost.add(usage.costUsd, labels);
      modelTokens.add(usage.inputTokens, { ...labels, type: 'input' });
      modelTokens.add(usage.outputTokens, { ...labels, type: 'output' });
    },
    logsDropped: (count) => logsDropped.add(count),
    httpRequest: ({ method, route, status, durationMs }) => httpRequests.record(durationMs / 1_000, { method, route, status }),
  };

  let stopped: Promise<void> | null = null;
  return {
    metrics,
    stop() {
      // The shutdown of the provider collects and exports the last values once.
      stopped ??= provider.shutdown();
      return stopped;
    },
  };
}

/**
 * Writes a warning when an export fails after an export that succeeded, and a line
 * when the exports succeed again. So a collector that is down gives two lines, not one each interval.
 */
function reportFailures(exporter: PushMetricExporter, out: OutputLine): PushMetricExporter {
  let failing = false;
  const wrapped: PushMetricExporter = {
    export(metrics, done) {
      exporter.export(metrics, (result) => {
        // The code 0 is `ExportResultCode.SUCCESS`.
        if (result.code !== 0 && !failing) {
          failing = true;
          writeLine(out, 'app', 'warn', 'The export of the metrics failed. The exporter tries again at the next interval.', {
            error: result.error?.message ?? 'unknown',
          });
        } else if (result.code === 0 && failing) {
          failing = false;
          writeLine(out, 'app', 'info', 'The export of the metrics works again.');
        }
        done(result);
      });
    },
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
  };
  if (exporter.selectAggregationTemporality !== undefined) {
    wrapped.selectAggregationTemporality = exporter.selectAggregationTemporality.bind(exporter);
  }
  if (exporter.selectAggregation !== undefined) wrapped.selectAggregation = exporter.selectAggregation.bind(exporter);
  return wrapped;
}
