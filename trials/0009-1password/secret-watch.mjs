// Trial 0009: a sketch of the part of the core that reads the secrets from a secret
// store adapter, and sees a change.
//
// - At startup, one `read` call reads each reference.
// - A check asks the adapter for its revision. Only a new revision reads the
//   references again.
// - A reload reads the references at once. An administrator starts it after a change
//   in 1Password.
// - `onChange(name)` gets each name whose value changed. The core then calls
//   `replace()` on the credential swap of that name.
//
// The watch keeps the last good value of each name in memory. So `use(name)` makes no
// call to the secret store, and a failed read keeps the old value in use.
import { createHash } from 'node:crypto';

const digest = (value) => createHash('sha256').update(value).digest('hex');

/**
 * - `store`: the secret store adapter.
 * - `references`: a map from each secret name to its reference, for example
 *   `connection.crm-db` to `op://Zelkova/crm-db/password`.
 * - `onChange(name)`: called for each name whose value changed.
 * - `onError(name, error)`: called for each failed read. `name` is null for a failure
 *   of the whole call.
 */
export function createSecretWatch({ store, references, onChange = () => {}, onError = () => {} }) {
  const values = new Map(); // name -> { value, digest }
  let revision = null;
  let timer;

  async function readAll() {
    const results = await store.read([...references.values()]);
    const changed = [];
    for (const [name, ref] of references) {
      const result = results.get(ref);
      if (result.error !== undefined) {
        onError(name, result.error);
        continue;
      }
      const next = digest(result.value);
      const before = values.get(name);
      values.set(name, { value: result.value, digest: next });
      if (before !== undefined && before.digest !== next) changed.push(name);
    }
    // One failed onChange must not stop the notice of the other names.
    for (const name of changed) {
      try {
        await onChange(name);
      } catch (error) {
        onError(name, error);
      }
    }
    return changed;
  }

  // A check and a reload run one after the other. Otherwise the slow answer of an
  // earlier read can put an old value back.
  let queue = Promise.resolve();
  const serial = (fn) => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };

  return {
    /** Startup: the revision, then one read of each reference. */
    start() {
      return serial(async () => {
        try {
          const next = await store.revision();
          await readAll();
          revision = next;
        } catch (error) {
          onError(null, error);
        }
      });
    },

    /** The last good value. It makes no call. A name with no good read gives `not_found`. */
    use(name) {
      const entry = values.get(name);
      if (entry === undefined) {
        const error = new Error(`The secret "${name}" has no value from the secret store.`);
        error.code = 'not_found';
        throw error;
      }
      return entry.value;
    },

    /** A check on the schedule. It reads the references only for a new revision. */
    check() {
      return serial(async () => {
        try {
          const next = await store.revision();
          if (next === revision) return [];
          // A failed read leaves the old revision, so the next check reads again.
          const changed = await readAll();
          revision = next;
          return changed;
        } catch (error) {
          onError(null, error);
          return [];
        }
      });
    },

    /** A manual reload. It reads each reference at once. */
    reload() {
      return serial(async () => {
        try {
          const next = await store.revision();
          const changed = await readAll();
          revision = next;
          return changed;
        } catch (error) {
          onError(null, error);
          return [];
        }
      });
    },

    /** Runs `check` every `intervalMs`. The timer does not keep the process alive. */
    schedule(intervalMs) {
      clearInterval(timer);
      timer = setInterval(() => void this.check(), intervalMs);
      timer.unref();
    },

    stop() {
      clearInterval(timer);
    },
  };
}
