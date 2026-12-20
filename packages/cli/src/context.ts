import type { Environment } from '@zelkovajs/core';
import type { MasterKeyProvider, StoreConnection } from '@zelkovajs/core/internal';

/** What a command reads and where it writes. A test gives each part. */
export interface CliContext {
  /** The project root. The default is the current directory. */
  cwd: string;
  env: Environment;
  /** Receives each line for the person at the terminal. */
  print(line: string): void;
  /** Receives each error line. */
  printError(line: string): void;
  /** Receives each JSON line of the modules. The default writes to standard output. */
  out?: (line: string) => void;
  /** The store connection. The default connects to `ZELKOVA_DATABASE_URL`. */
  connection?: StoreConnection;
  /** The default reads the master key settings from the environment. */
  masterKeyProvider?: MasterKeyProvider;
  /** The connection for the migrations of an adapter. The default connects to `ZELKOVA_MIGRATE_URL__<ADAPTER>`. */
  migrateConnection?: (adapter: string) => StoreConnection;
}

export function defaultContext(): CliContext {
  return {
    cwd: process.cwd(),
    env: process.env,
    print: (line) => process.stdout.write(`${line}\n`),
    printError: (line) => process.stderr.write(`${line}\n`),
  };
}

/** The connection and the master key provider of the context, for `storeAccess`. */
export function overrideOf(context: CliContext): { connection?: StoreConnection; masterKeyProvider?: MasterKeyProvider } {
  return {
    ...(context.connection !== undefined ? { connection: context.connection } : {}),
    ...(context.masterKeyProvider !== undefined ? { masterKeyProvider: context.masterKeyProvider } : {}),
  };
}
