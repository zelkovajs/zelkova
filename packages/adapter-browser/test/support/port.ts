import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { BrowserSessions, BrowserStatus, StorageState } from '@zelkovajs/adapter-kit/contracts';

// A port in memory with the rules of the port of the core (#409): the version check of
// `write`, `markExpired` and `markActive`, and the limit of live leases.

export interface MemoryPort extends BrowserSessions {
  session: StorageState | null;
  version: number;
  status: BrowserStatus;
  /** The number of live leases now, and the largest number so far. */
  live: number;
  maxLive: number;
  /** Runs after each read, before the adapter continues. */
  afterRead: (() => void) | null;
  /** Deletes the session, adds 1 to the version and sets needs-login, as a log out does. */
  logOut(): void;
}

export function memoryPort(session: StorageState | null, limit = 1): MemoryPort {
  const port: MemoryPort = {
    session,
    version: session === null ? 0 : 1,
    status: session === null ? 'needs-login' : 'active',
    live: 0,
    maxLive: 0,
    afterRead: null,
    async lease(_name, signal) {
      while (port.live >= limit) {
        if (signal.aborted) throw signal.reason;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      port.live += 1;
      port.maxLive = Math.max(port.maxLive, port.live);
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          port.live -= 1;
        },
      };
    },
    async read() {
      const result = { state: port.session === null ? null : structuredClone(port.session), version: port.version };
      port.afterRead?.();
      return result;
    },
    async write(name, state, version) {
      if (version !== port.version) throw new ZelkovaError('conflict', 'A newer session exists.', { connection: name });
      port.session = structuredClone(state);
      port.version += 1;
      return { version: port.version };
    },
    async markExpired(_name, version) {
      if (port.status === 'active' && version === port.version) port.status = 'expired';
    },
    async markActive(_name, version) {
      if (port.status === 'expired' && version === port.version) port.status = 'active';
    },
    logOut() {
      port.session = null;
      port.version += 1;
      port.status = 'needs-login';
    },
  };
  return port;
}
