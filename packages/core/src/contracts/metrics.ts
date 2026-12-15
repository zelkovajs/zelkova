// The metrics of SPECS.md, section "Application", part "Metrics". Each module records
// its events through this interface, so no module except the application module
// depends on the OpenTelemetry SDK. Each method takes only safe labels: a workflow
// name, a model name, a route pattern or a status. No method takes an account ID, a
// run ID or organization data.

/** The outcome of a finished run. */
export type RunOutcome = 'succeeded' | 'failed' | 'cancelled';

/** The token counts and the cost of one model call. */
export interface ModelCallUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** The vendor's model ID of the fallback model that answered, if one answered (#752). */
  servedBy?: string;
}

/** One answered HTTP request. */
export interface HttpRequestRecord {
  method: string;
  /** The route pattern, for example `/v1/runs/:id`. Never the raw path. */
  route: string;
  status: number;
  durationMs: number;
}

/** The events that the modules record for the metrics. The application module exports them. */
export interface Metrics {
  /** A run of this instance changed to a finished status. */
  runFinished(outcome: RunOutcome): void;
  /** A step of a run of `workflow` failed, and the runtime tries it again. */
  stepRetried(workflow: string): void;
  /** A call to the model `model` returned a response. */
  modelCalled(model: string, usage: ModelCallUsage): void;
  /** The logger dropped `count` entries from a full buffer. */
  logsDropped(count: number): void;
  /** The web server answered a request. */
  httpRequest(request: HttpRequestRecord): void;
}

/** The metrics of an instance without `telemetry.otlpEndpoint`: each method does nothing. */
export const noMetrics: Metrics = {
  runFinished() {},
  stepRetried() {},
  modelCalled() {},
  logsDropped() {},
  httpRequest() {},
};
