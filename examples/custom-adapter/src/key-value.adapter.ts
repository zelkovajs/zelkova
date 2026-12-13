import { z } from 'zod';

import { DatabaseAdapter, ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { AdapterCallContext, AdapterOperation, ConfiguredAdapter, DataAdapter } from '@zelkovajs/adapter-kit/contracts';

import { ServiceClient } from './service.js';
import type { ServiceConfig } from './service.js';

/** The configuration of `KeyValueAdapter`. */
export type KeyValueConfig = ServiceConfig;

// #region operations
const Key = z.string().min(1).max(200);

/** The operations of the adapter. A data context can call only these. */
const OPERATIONS = {
  getValue: {
    input: z.object({ key: Key }),
    output: z.object({ key: z.string(), value: z.string() }),
    effect: 'read',
  },
  setValue: {
    input: z.object({ key: Key, value: z.string().max(10_000) }),
    output: z.object({ key: z.string(), value: z.string() }),
    effect: 'write',
  },
} satisfies Record<string, AdapterOperation>;

type OperationName = keyof typeof OPERATIONS;
// #endregion operations

// #region adapter
/** A data adapter for the key-value store of the example service. */
@DatabaseAdapter({ kind: 'example-kv' })
export class KeyValueAdapter implements DataAdapter {
  /** `@DatabaseAdapter` adds this method. TypeScript does not see it, so the class declares it. */
  declare static configure: (config: KeyValueConfig) => ConfiguredAdapter;

  #client: ServiceClient | null = null;

  constructor(private readonly config: KeyValueConfig) {}

  async open(credential: string | null): Promise<void> {
    this.#client = await ServiceClient.open(this.config, credential);
  }

  async close(): Promise<void> {
    this.#client = null;
  }

  operations(): Readonly<Record<string, AdapterOperation>> {
    return OPERATIONS;
  }
  // #endregion adapter

  // #region execute
  /**
   * Runs one listed operation.
   * @throws {ZelkovaError} `internal` for an operation that the adapter does not list,
   *   and `invalid_input` for an input that fails the schema of the operation.
   */
  async execute(operation: string, input: unknown, ctx: AdapterCallContext): Promise<unknown> {
    if (!Object.hasOwn(OPERATIONS, operation)) {
      throw new ZelkovaError('internal', `The key-value adapter does not list the operation "${operation}".`, { operation });
    }
    const name = operation as OperationName;
    const parsed = OPERATIONS[name].input.safeParse(input);
    if (!parsed.success) {
      throw new ZelkovaError('invalid_input', `The input of the operation "${operation}" is not valid.`, { operation });
    }
    const client = this.#client;
    if (client === null) throw new ZelkovaError('source_unavailable', 'The key-value adapter is not open.', { operation });

    const path = `/v1/kv/${encodeURIComponent(parsed.data.key)}`;
    if (name === 'getValue') return client.json({ method: 'GET', path }, ctx);
    const { value } = parsed.data as z.infer<typeof OPERATIONS.setValue.input>;
    // `send` puts `ctx.idempotencyKey` in the request. A retried step sends the same key.
    return client.json({ method: 'PUT', path, body: JSON.stringify({ value }), contentType: 'application/json' }, ctx);
  }
  // #endregion execute
}
