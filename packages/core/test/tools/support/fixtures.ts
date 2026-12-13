import { z } from 'zod';

import { ZelkovaError } from '../../../src/contracts/index.js';
import { DataContext, DataSource, Operation } from '../../../src/data/index.js';
import { DatabaseAdapter, configureAdapter } from '@zelkovajs/adapter-kit/contracts';
import type { DataAdapterClient, OperationContext } from '../../../src/data/index.js';
import type { AdapterCallContext, AdapterOperation, DataAdapter } from '@zelkovajs/adapter-kit/contracts';

/** What a test controls for one fake adapter. */
export interface FakeSystem {
  /** Each call that reached the adapter: the operation name and the input. */
  calls: Array<{ operation: string; input: unknown; ctx: AdapterCallContext }>;
  /** The result of each operation. */
  results: Record<string, unknown>;
  /** If set, the next calls throw this error. `times` counts down to 0, and then the calls succeed. */
  failure?: { error: Error; times: number };
}

export interface FakeConfig {
  system: FakeSystem;
  operations: Record<string, AdapterOperation>;
  credentials?: string;
}

/** A database adapter that a test controls through its `FakeSystem`. */
@DatabaseAdapter({ kind: 'fake' })
export class FakeDatabase implements DataAdapter {
  credential: string | null | undefined;

  constructor(private readonly config: FakeConfig) {}

  operations() {
    return this.config.operations;
  }

  async open(credential: string | null) {
    this.credential = credential;
  }

  async close() {}

  async execute(operation: string, input: unknown, ctx: AdapterCallContext) {
    const system = this.config.system;
    system.calls.push({ operation, input, ctx });
    if (system.failure !== undefined && system.failure.times > 0) {
      system.failure.times -= 1;
      throw system.failure.error;
    }
    return system.results[operation] ?? null;
  }
}

export function fakeSystem(results: Record<string, unknown> = {}): FakeSystem {
  return { calls: [], results };
}

export const crmOperations = {
  customerByEmail: { input: z.object({ email: z.string() }), effect: 'read' },
  addNote: { input: z.object({ note: z.string() }), effect: 'write' },
} satisfies Record<string, AdapterOperation>;

export const contractOperations = {
  contracts: { input: z.object({ customerId: z.string() }), effect: 'read' },
} satisfies Record<string, AdapterOperation>;

export function fakeAdapter(system: FakeSystem, operations: Record<string, AdapterOperation>, credentials?: string) {
  return configureAdapter(FakeDatabase, { system, operations, ...(credentials !== undefined ? { credentials } : {}) });
}

export const unavailable = (): ZelkovaError => new ZelkovaError('source_unavailable', 'The system does not answer.');

@DataContext('crm')
export class CrmContext {
  constructor(
    @DataSource('crm-db') private readonly db: DataAdapterClient,
    @DataSource('drive') private readonly drive: DataAdapterClient,
    @DataSource('nas') private readonly nas: DataAdapterClient,
  ) {}

  @Operation({ input: z.object({ email: z.string().email() }), permissions: ['crm:read'] })
  customerByEmail(input: { email: string }) {
    return this.db.execute('customerByEmail', input);
  }

  @Operation({ input: z.object({}), permissions: ['crm:read'] })
  async whoAmI(_input: object, ctx: OperationContext) {
    return { runId: ctx.runId, accountId: ctx.accountId, idempotencyKey: ctx.idempotencyKey };
  }

  @Operation({ input: z.object({ note: z.string() }), permissions: ['crm:write'], effect: 'write' })
  addNote(input: { note: string }) {
    return this.db.execute('addNote', input);
  }

  @Operation({ input: z.object({ customerId: z.string() }), permissions: ['crm:read'], onSourceFailure: 'partial' })
  async contractsFor({ customerId }: { customerId: string }) {
    const [current, archived] = await Promise.all([
      this.drive.execute<string[] | null>('contracts', { customerId }),
      this.nas.execute<string[] | null>('contracts', { customerId }),
    ]);
    return [...(current ?? []), ...(archived ?? [])];
  }

  @Operation({ input: z.object({ customerId: z.string() }), permissions: ['crm:read'] })
  async contractsStrict({ customerId }: { customerId: string }) {
    const current = await this.drive.execute<string[]>('contracts', { customerId });
    const archived = await this.nas.execute<string[]>('contracts', { customerId });
    return [...current, ...archived];
  }

  @Operation({ input: z.object({}), permissions: ['crm:read'], output: z.array(z.string()) })
  async badOutput() {
    return [1, 2, 3];
  }

  /** Not an operation. It calls a data client, which works only inside an operation. */
  async rawLookup(email: string) {
    return this.db.execute('customerByEmail', { email });
  }
}
