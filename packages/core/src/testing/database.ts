import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '../contracts/index.js';
import type { ErrorCode } from '../contracts/index.js';
import type { AdapterCallContext, DataAdapter } from '@zelkovajs/adapter-kit/contracts';

/** An operation name and an input. */
export type AdapterCall = readonly [operation: string, input: unknown];

/**
 * The sample calls of `databaseAdapterConformance`. SPECS.md, section "Testing module",
 * gives `read` and `missing`. The other fields are additions.
 */
export interface DatabaseConformanceSample {
  /** A listed operation and a valid input. The call succeeds. */
  read: AdapterCall;
  /** An operation that the adapter does not list, and an input. The call fails with `internal`. */
  missing: AdapterCall;
  /** The credential that opens the adapter. Default `null`. */
  credential?: string | null;
  /** A credential that the system rejects. If it is given, `open` with it fails with `source_unavailable`. */
  rejectedCredential?: string;
  /**
   * A browser adapter gets its session from the port, not from `open`. `make` returns a
   * new adapter whose port gives a session that the site refuses. If it is given,
   * `open(null)` succeeds, and the call fails with `source_unavailable` and
   * `details.reason = 'credential_rejected'`.
   */
  rejectedSession?: { make: () => Promise<DataAdapter>; call: AdapterCall };
  /** An input that fails the schema of the `read` operation. Default: the suite tries a few values. */
  invalidInput?: unknown;
  /** A listed operation and an input that runs for some seconds. If it is given, the suite aborts it. */
  slow?: AdapterCall;
  /** Calls that fail, and the contract error code of each. */
  errors?: ReadonlyArray<{ call: AdapterCall; code: ErrorCode }>;
}

/** The longest time from an abort to the end of a call. */
export const ABORT_LIMIT_MS = 2_000;

const INVALID_CANDIDATES: readonly unknown[] = [Symbol('not an input'), undefined, null, 42, 'text', [], {}];

/**
 * Registers the database adapter conformance suite with Vitest.
 *
 * `make` returns a new adapter that is not open. The suite opens each adapter with
 * `sample.credential` and closes it after the test. The suite checks that only listed
 * operations run, that the adapter validates inputs, that errors map to contract
 * errors, that an aborted signal stops a call, and that a rejected credential fails
 * `open` with `source_unavailable`. For a browser adapter, a rejected session fails a
 * call with `credential_rejected`.
 */
export function databaseAdapterConformance(make: () => Promise<DataAdapter>, sample: DatabaseConformanceSample): void {
  describe('database adapter conformance', () => {
    const opened: DataAdapter[] = [];

    const openAdapter = async (): Promise<DataAdapter> => {
      const adapter = await make();
      await adapter.open(sample.credential ?? null);
      opened.push(adapter);
      return adapter;
    };

    const context = (signal: AbortSignal = new AbortController().signal): AdapterCallContext => ({
      signal,
      idempotencyKey: 'conformance:call',
    });

    const failure = async (promise: Promise<unknown>): Promise<ZelkovaError> => {
      const error = await promise.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error, 'the call must fail').toBeDefined();
      expect(error, 'an adapter must throw a ZelkovaError').toBeInstanceOf(ZelkovaError);
      return error as ZelkovaError;
    };

    afterEach(async () => {
      for (const adapter of opened.splice(0)) await adapter.close();
    });

    it('lists each operation with an input schema and an effect', async () => {
      const adapter = await openAdapter();
      const operations = adapter.operations();
      expect(Object.keys(operations).length).toBeGreaterThan(0);
      for (const operation of Object.values(operations)) {
        expect(typeof operation.input.safeParse).toBe('function');
        expect(['read', 'write']).toContain(operation.effect);
      }
      expect(Object.hasOwn(operations, sample.read[0])).toBe(true);
    });

    it('runs a listed operation', async () => {
      const adapter = await openAdapter();
      await expect(adapter.execute(sample.read[0], sample.read[1], context())).resolves.not.toBeInstanceOf(Error);
    });

    it('refuses an operation that it does not list, with internal', async () => {
      const adapter = await openAdapter();
      expect(Object.hasOwn(adapter.operations(), sample.missing[0])).toBe(false);
      const error = await failure(adapter.execute(sample.missing[0], sample.missing[1], context()));
      expect(error.code).toBe('internal');
    });

    it('refuses an input that fails the schema, with invalid_input', async () => {
      const adapter = await openAdapter();
      const schema = adapter.operations()[sample.read[0]]!.input;
      const candidates = Object.hasOwn(sample, 'invalidInput') ? [sample.invalidInput] : INVALID_CANDIDATES;
      const index = candidates.findIndex((candidate) => !schema.safeParse(candidate).success);
      expect(index, 'no candidate fails the schema: give sample.invalidInput').toBeGreaterThanOrEqual(0);
      const error = await failure(adapter.execute(sample.read[0], candidates[index], context()));
      expect(error.code).toBe('invalid_input');
    });

    it('stops a call when the signal aborted before the call', async () => {
      const adapter = await openAdapter();
      const controller = new AbortController();
      controller.abort();
      const error = await failure(adapter.execute(sample.read[0], sample.read[1], context(controller.signal)));
      expect(error.code).toBe('cancelled');
    });

    it.skipIf(sample.slow === undefined)('stops a long call when the signal aborts', async () => {
      const adapter = await openAdapter();
      const [operation, input] = sample.slow!;
      const controller = new AbortController();
      const call = adapter.execute(operation, input, context(controller.signal));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      controller.abort();
      const error = await failure(call);
      expect(error.code).toBe('cancelled');
      expect(Date.now() - started).toBeLessThan(ABORT_LIMIT_MS);
      // After the stop, the adapter still runs calls.
      await expect(adapter.execute(sample.read[0], sample.read[1], context())).resolves.not.toBeInstanceOf(Error);
    });

    it.skipIf((sample.errors ?? []).length === 0)('maps each error to a contract error', async () => {
      const adapter = await openAdapter();
      for (const { call, code } of sample.errors ?? []) {
        const error = await failure(adapter.execute(call[0], call[1], context()));
        expect(error.code, `the error code of "${call[0]}"`).toBe(code);
      }
    });

    it.skipIf(sample.rejectedCredential === undefined)('fails to open with a rejected credential, with source_unavailable', async () => {
      const adapter = await make();
      const error = await failure(adapter.open(sample.rejectedCredential!));
      expect(error.code).toBe('source_unavailable');
      await adapter.close();
    });

    it.skipIf(sample.rejectedSession === undefined)('fails a call with a rejected session, with credential_rejected', async () => {
      const { make: makeRejected, call } = sample.rejectedSession!;
      const adapter = await makeRejected();
      await adapter.open(null);
      opened.push(adapter);
      const error = await failure(adapter.execute(call[0], call[1], context()));
      expect(error.code).toBe('source_unavailable');
      expect(error.details?.['reason']).toBe('credential_rejected');
    });
  });
}
