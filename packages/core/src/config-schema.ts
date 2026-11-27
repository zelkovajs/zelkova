import { z } from 'zod';

import { IDENTITY_SETTING_DEFAULTS } from '@zelkovajs/identity';
import type { IdentitySettingsInput } from '@zelkovajs/identity';
import { LLM_SETTING_DEFAULTS } from '@zelkovajs/llm';
import type { LlmSettingsInput } from '@zelkovajs/llm';
import { LOG_SETTING_DEFAULTS } from '@zelkovajs/logger';
import type { LogSettingsInput } from '@zelkovajs/logger';
import { RUNTIME_SETTING_DEFAULTS } from '@zelkovajs/runtime';
import type { RuntimeSettingsInput } from '@zelkovajs/runtime';
import { SERVER_SETTING_DEFAULTS } from '@zelkovajs/server';
import type { ServerSettingsInput } from '@zelkovajs/server';
import { STORE_SETTING_DEFAULTS } from '@zelkovajs/store';
import type { StoreSettingsInput } from '@zelkovajs/store';
import { TOOL_SETTING_DEFAULTS } from '@zelkovajs/tools';
import type { ToolSettingsInput } from '@zelkovajs/tools';
import { positiveDuration } from '@zelkovajs/contracts';
import type { Duration } from '@zelkovajs/contracts';

import { TELEMETRY_SETTING_DEFAULTS } from './telemetry.js';
import type { TelemetrySettingsInput } from './telemetry.js';

// One zod schema for each section of `zelkova.config.ts` that the code reads. The
// modules export their settings types and defaults, but no zod schemas. So this file
// holds the schema of each section, and the startup checks of each module run after
// the zod validation. A section of a later milestone is not here, so a value in it
// stops startup as an unknown key.

/** The settings of the application module itself. */
export interface AppSettingsInput {
  /** `app.shutdownTimeout`: the limit of the whole shutdown. */
  shutdownTimeout?: Duration;
  /** Each other key under `app` belongs to the application, which reads it with `setting('app.*')`. */
  [key: string]: unknown;
}

/** The input of `defineConfig`: the content of `zelkova.config.ts`. */
export interface ZelkovaConfigInput {
  store?: StoreSettingsInput;
  logs?: LogSettingsInput;
  identity?: Omit<IdentitySettingsInput, 'publicUrl'>;
  runtime?: Omit<RuntimeSettingsInput, 'startRate'>;
  router?: { startRate?: number };
  llm?: LlmSettingsInput;
  tools?: ToolSettingsInput;
  server?: Partial<ServerSettingsInput>;
  telemetry?: TelemetrySettingsInput;
  app?: AppSettingsInput;
}

/** The configuration after the merge and the validation. `server.publicUrl` is then set. */
export interface ZelkovaConfig extends Required<Omit<ZelkovaConfigInput, 'server' | 'telemetry' | 'app'>> {
  server: ServerSettingsInput;
  telemetry: TelemetrySettingsInput & { interval: Duration };
  app: AppSettingsInput & { shutdownTimeout: Duration };
}

export const APP_SETTING_DEFAULTS = { shutdownTimeout: '45s' } as const;

const duration = z.string().regex(/^\d+(ms|s|m|h|d)$/, 'Use a whole number and a unit: ms, s, m, h or d.');
const count = z.number();
/** A duration longer than 0ms. The check uses `positiveDuration`, as each module does for its own durations. */
const positive = duration.refine((value) => {
  try {
    positiveDuration('', value);
    return true;
  } catch {
    return false;
  }
}, 'Use a duration longer than 0ms.');

const schema = z.strictObject({
  store: z.strictObject({
    pool: z.strictObject({ max: count.optional() }).optional(),
    statementTimeout: duration.optional(),
    secretCacheTtl: duration.optional(),
    retention: z
      .strictObject({ interval: duration.optional(), batchSize: count.optional(), maxRuntime: duration.optional() })
      .optional(),
  }),
  logs: z.strictObject({
    flushInterval: duration.optional(),
    batchSize: count.optional(),
    bufferMax: count.optional(),
    shutdownFlush: duration.optional(),
    retention: duration.optional(),
    maxDataBytes: count.optional(),
    stdout: z.boolean().optional(),
  }),
  identity: z.strictObject({
    session: z.strictObject({ lifetime: duration.optional(), extendAfter: duration.optional() }).optional(),
    password: z.strictObject({ minLength: count.optional() }).optional(),
    signIn: z.strictObject({ maxFailures: count.optional() }).optional(),
  }),
  runtime: z.strictObject({
    maxRunning: count.optional(),
    defaultRunTimeout: duration.optional(),
    defaultStepTimeout: duration.optional(),
    defaultRetry: z
      .strictObject({ attempts: count.optional(), initial: duration.optional(), max: duration.optional() })
      .optional(),
    maxStepResultBytes: count.optional(),
    defaultRetention: duration.optional(),
    maxInputBytes: count.optional(),
  }),
  router: z.strictObject({ startRate: count.optional() }),
  llm: z.strictObject({
    defaultModel: z.string().optional(),
    defaultMaxOutputTokens: count.optional(),
    defaultMaxTurns: count.optional(),
    callTimeout: duration.optional(),
    retry: z.strictObject({ attempts: count.optional() }).optional(),
    credentialDrainTimeout: duration.optional(),
  }),
  tools: z.strictObject({ maxResultBytes: count.optional() }),
  server: z.strictObject({
    publicUrl: z.string(),
    port: count.optional(),
    allowedOrigins: z.array(z.string()).optional(),
    trustProxy: z.union([z.boolean(), z.array(z.string())]).optional(),
    maxBodyBytes: count.optional(),
    requestTimeout: duration.optional(),
    shutdownGrace: duration.optional(),
  }),
  telemetry: z.strictObject({
    otlpEndpoint: z.url({ protocol: /^https?$/, error: 'Use an http or https URL.' }).optional(),
    interval: positive,
  }),
  app: z.looseObject({ shutdownTimeout: duration }),
});

/** Validates the merged configuration once. Returns the problems, or the configuration. */
export function validateConfig(merged: unknown): { config: ZelkovaConfig } | { problems: string[] } {
  const result = schema.safeParse(merged);
  if (result.success) return { config: result.data as ZelkovaConfig };
  const problems: string[] = [];
  for (const issue of result.error.issues) {
    const path = issue.path.map(String).join('.');
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        const full = path === '' ? key : `${path}.${key}`;
        problems.push(`The setting ${full} is not known. Check the name for a typo.`);
      }
    } else if (issue.code === 'invalid_type' && valueAt(merged, issue.path) === undefined) {
      problems.push(`The setting ${path} is required.`);
    } else {
      problems.push(`The setting ${path} is not valid: ${issue.message}`);
    }
  }
  return { problems };
}

function valueAt(value: unknown, path: readonly PropertyKey[]): unknown {
  let current = value;
  for (const part of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<PropertyKey, unknown>)[part];
  }
  return current;
}

/** How a `ZELKOVA__` variable turns into the type of its setting. */
export type LeafKind = 'string' | 'number' | 'boolean' | 'list' | 'boolean-or-list';

/** The type of each setting that a `ZELKOVA__` variable can set, by path. `app.*` is free. */
export const SETTING_KINDS: ReadonlyMap<string, LeafKind> = new Map<string, LeafKind>([
  ['store.pool.max', 'number'],
  ['store.statementTimeout', 'string'],
  ['store.secretCacheTtl', 'string'],
  ['store.retention.interval', 'string'],
  ['store.retention.batchSize', 'number'],
  ['store.retention.maxRuntime', 'string'],
  ['logs.flushInterval', 'string'],
  ['logs.batchSize', 'number'],
  ['logs.bufferMax', 'number'],
  ['logs.shutdownFlush', 'string'],
  ['logs.retention', 'string'],
  ['logs.maxDataBytes', 'number'],
  ['logs.stdout', 'boolean'],
  ['identity.session.lifetime', 'string'],
  ['identity.session.extendAfter', 'string'],
  ['identity.password.minLength', 'number'],
  ['identity.signIn.maxFailures', 'number'],
  ['runtime.maxRunning', 'number'],
  ['runtime.defaultRunTimeout', 'string'],
  ['runtime.defaultStepTimeout', 'string'],
  ['runtime.defaultRetry.attempts', 'number'],
  ['runtime.defaultRetry.initial', 'string'],
  ['runtime.defaultRetry.max', 'string'],
  ['runtime.maxStepResultBytes', 'number'],
  ['runtime.defaultRetention', 'string'],
  ['runtime.maxInputBytes', 'number'],
  ['router.startRate', 'number'],
  ['llm.defaultModel', 'string'],
  ['llm.defaultMaxOutputTokens', 'number'],
  ['llm.defaultMaxTurns', 'number'],
  ['llm.callTimeout', 'string'],
  ['llm.retry.attempts', 'number'],
  ['llm.credentialDrainTimeout', 'string'],
  ['tools.maxResultBytes', 'number'],
  ['server.publicUrl', 'string'],
  ['server.port', 'number'],
  ['server.allowedOrigins', 'list'],
  ['server.trustProxy', 'boolean-or-list'],
  ['server.maxBodyBytes', 'number'],
  ['server.requestTimeout', 'string'],
  ['server.shutdownGrace', 'string'],
  ['telemetry.otlpEndpoint', 'string'],
  ['telemetry.interval', 'string'],
  ['app.shutdownTimeout', 'string'],
]);

/** The defaults of each module, from its Configuration table. They are the first layer of the merge. */
export function moduleDefaults(): Record<string, unknown> {
  const { startRate, ...runtime } = RUNTIME_SETTING_DEFAULTS;
  return structuredClone({
    store: STORE_SETTING_DEFAULTS,
    logs: LOG_SETTING_DEFAULTS,
    identity: IDENTITY_SETTING_DEFAULTS,
    runtime,
    router: { startRate },
    llm: LLM_SETTING_DEFAULTS,
    tools: TOOL_SETTING_DEFAULTS,
    server: SERVER_SETTING_DEFAULTS,
    telemetry: TELEMETRY_SETTING_DEFAULTS,
    app: APP_SETTING_DEFAULTS,
  }) as Record<string, unknown>;
}
