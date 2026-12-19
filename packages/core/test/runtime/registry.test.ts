import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';
import { checkRoles, defineRoles } from '../../src/access/index.js';

import {
  NonRetryableError,
  RUNTIME_SETTING_DEFAULTS,
  Workflow,
  defineWorkflows,
  fromNonRetryable,
  resolveRuntimeSettings,
  workflowOptionsOf,
} from '../../src/runtime/index.js';
import type { WorkflowClass, WorkflowOptions } from '../../src/runtime/index.js';

type Options = WorkflowOptions<z.ZodTypeAny>;

function workflow(overrides: Partial<Options> = {}): WorkflowClass {
  @Workflow({
    name: 'report',
    description: 'A report.',
    input: z.object({ month: z.string() }),
    version: 1,
    permissions: ['reports:run'],
    ...overrides,
  })
  class Report {
    async run(): Promise<unknown> {
      return null;
    }
  }
  return Report;
}

function problemsOf(classes: WorkflowClass[], options: Parameters<typeof defineWorkflows>[1] = {}): string[] {
  try {
    defineWorkflows(classes, { out: () => {}, ...options });
  } catch (error) {
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).code).toBe('invalid_input');
    return (error as ZelkovaError).details?.problems as string[];
  }
  return [];
}

describe('@Workflow and defineWorkflows', () => {
  it('records the options and builds the registry, with JSON Schema and parsed durations', () => {
    const Report = workflow({ timeout: '2h', retention: '7d', concurrency: 1, autoApprove: ['save-report'] });
    expect(workflowOptionsOf(Report)?.name).toBe('report');
    const lines: string[] = [];
    const registry = defineWorkflows([Report], { tools: new Set(['save-report']), out: (line) => lines.push(line) });

    const definition = registry.get('report');
    expect(definition).toMatchObject({ name: 'report', version: 1, timeoutMs: 7_200_000, retentionMs: 604_800_000, concurrency: 1 });
    expect(definition?.inputSchema).toMatchObject({ type: 'object', required: ['month'] });
    expect(registry.all()).toHaveLength(1);
    expect(registry.get('other')).toBeUndefined();
    expect([...registry.declared().all()]).toEqual([['reports:run', ['workflow:report']]]);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ level: 'info', workflow: 'report', tool: 'save-report' }),
    ]);
  });

  it('refuses two workflows with one name', () => {
    expect(problemsOf([workflow(), workflow()])).toEqual(['Two workflows have the name "report".']);
  });

  it('refuses a version that is not a positive integer', () => {
    for (const version of [0, -1, 1.5, Number.NaN]) {
      expect(problemsOf([workflow({ version })])).toEqual([expect.stringContaining('A version must be a positive integer.')]);
    }
  });

  it('refuses an input schema that JSON Schema cannot express, and an input that is not a zod schema', () => {
    expect(problemsOf([workflow({ input: z.object({ day: z.date() }) })])).toEqual([
      expect.stringContaining('has an input schema that JSON Schema cannot express'),
    ]);
    expect(problemsOf([workflow({ input: { month: 'string' } as unknown as z.ZodTypeAny })])).toEqual([
      expect.stringContaining('has an input that is not a zod schema'),
    ]);
  });

  it('refuses a bad name, a bad permission, a bad duration, a bad concurrency and a class without the decorator', () => {
    class Plain {
      async run(): Promise<unknown> {
        return null;
      }
    }
    const problems = problemsOf([
      workflow({ name: 'Monthly Report' }),
      workflow({ name: 'b', permissions: ['reports'] as unknown as Options['permissions'] }),
      workflow({ name: 'c', timeout: '1 hour' as Options['timeout'] }),
      workflow({ name: 'd', concurrency: 0 }),
      Plain,
    ]);
    expect(problems).toEqual([
      expect.stringContaining('has a name that does not match'),
      expect.stringContaining('declares the permission "reports"'),
      expect.stringContaining('has the timeout "1 hour"'),
      expect.stringContaining('has the concurrency 0'),
      'The class "Plain" has no @Workflow decorator.',
    ]);
  });

  it('declares each answer permission once, so a role can grant a permission that only a wait uses', () => {
    const registry = defineWorkflows([workflow({ answerPermissions: ['reports:approve', 'reports:run'] })], { out: () => {} });
    expect(registry.get('report')?.answerPermissions).toEqual(['reports:approve', 'reports:run']);
    expect([...registry.declared().all()]).toEqual([
      ['reports:run', ['workflow:report']],
      ['reports:approve', ['workflow:report']],
    ]);
    const roles = defineRoles({ reporter: ['reports:run'], approver: ['reports:approve'] });
    expect(checkRoles(roles, registry.declared()).problems).toEqual([]);

    // Without the declaration, the startup check of the grants refuses the role that grants it.
    const plain = defineWorkflows([workflow()], { out: () => {} });
    expect(checkRoles(roles, plain.declared()).problems).toEqual([
      'The role "approver" grants "reports:approve", but no workflow, tool, operation or model declares it.',
    ]);
  });

  it('refuses an answer permission that is not <namespace>:<action>, and answerPermissions that is not a list', () => {
    expect(problemsOf([workflow({ answerPermissions: ['approve'] as unknown as Options['answerPermissions'] })])).toEqual([
      expect.stringContaining('declares the answer permission "approve"'),
    ]);
    expect(problemsOf([workflow({ answerPermissions: 'reports:approve' as unknown as Options['answerPermissions'] })])).toEqual([
      expect.stringContaining('has an answerPermissions value that is not a list'),
    ]);
  });

  it('refuses an autoApprove entry for a tool that the registry does not have', () => {
    expect(problemsOf([workflow({ autoApprove: ['delete-all'] })], { tools: new Set(['save-report']) })).toEqual([
      expect.stringContaining('auto-approves the tool "delete-all"'),
    ]);
  });
});

describe('NonRetryableError', () => {
  it('becomes ZelkovaError non_retryable', () => {
    const converted = fromNonRetryable(new NonRetryableError('stop'));
    expect(converted).toBeInstanceOf(ZelkovaError);
    expect((converted as ZelkovaError).code).toBe('non_retryable');
    const other = new Error('other');
    expect(fromNonRetryable(other)).toBe(other);
  });
});

describe('resolveRuntimeSettings', () => {
  it('applies the defaults', () => {
    expect(resolveRuntimeSettings()).toEqual({
      maxRunning: 10,
      heartbeatMs: 10_000,
      instanceTimeoutMs: 60_000,
      sweepIntervalMs: 10_000,
      shutdownGraceMs: 30_000,
      defaultRunTimeoutMs: 3_600_000,
      defaultStepTimeoutMs: 300_000,
      defaultWaitTimeoutMs: 7 * 86_400_000,
      defaultRetry: { attempts: 3, initialMs: 1_000, maxMs: 300_000 },
      maxStepResultBytes: 4 * 1024 * 1024,
      defaultRetentionMs: 30 * 86_400_000,
      maxInputBytes: 1024 * 1024,
      startRate: 60,
    });
    expect(RUNTIME_SETTING_DEFAULTS.startRate).toBe(60);
  });

  it('refuses a value that is not valid', () => {
    expect(() => resolveRuntimeSettings({ startRate: 0 })).toThrow(/router.startRate/);
    expect(() => resolveRuntimeSettings({ defaultRunTimeout: '0s' })).toThrow(/runtime.defaultRunTimeout/);
    expect(() => resolveRuntimeSettings({ defaultRetention: 'soon' as '1d' })).toThrow(/runtime.defaultRetention/);
    expect(() => resolveRuntimeSettings({ maxRunning: 0 })).toThrow(/runtime.maxRunning/);
    expect(() => resolveRuntimeSettings({ defaultStepTimeout: '0ms' })).toThrow(/runtime.defaultStepTimeout/);
    expect(() => resolveRuntimeSettings({ defaultRetry: { attempts: 0 } })).toThrow(/runtime.defaultRetry.attempts/);
    expect(() => resolveRuntimeSettings({ defaultRetry: { initial: '10s', max: '1s' } })).toThrow(/runtime.defaultRetry.max/);
    expect(() => resolveRuntimeSettings({ heartbeat: '0s' })).toThrow(/runtime.heartbeat/);
    expect(() => resolveRuntimeSettings({ sweepInterval: '0s' })).toThrow(/runtime.sweepInterval/);
    expect(() => resolveRuntimeSettings({ shutdownGrace: '0s' })).toThrow(/runtime.shutdownGrace/);
    // runtime.instanceTimeout must be at least three heartbeats.
    expect(() => resolveRuntimeSettings({ heartbeat: '10s', instanceTimeout: '29s' })).toThrow(/runtime.instanceTimeout/);
    expect(resolveRuntimeSettings({ heartbeat: '10s', instanceTimeout: '30s' }).instanceTimeoutMs).toBe(30_000);
    // A partial retry setting keeps the defaults of the other fields.
    expect(resolveRuntimeSettings({ defaultRetry: { attempts: 5 } }).defaultRetry).toEqual({ attempts: 5, initialMs: 1_000, maxMs: 300_000 });
  });
});
