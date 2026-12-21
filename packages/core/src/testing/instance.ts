import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

import type { PGlite } from '@electric-sql/pglite';

import { StartupError, migrateApplication, moduleContributions, moduleOptionsOf } from '../index.js';
import { appContributions } from '../app-migrations.js';
import type { ExecutorDeps, StartedApplication } from '../index.js';
import { memoryExecutor } from '../runtime/index.js';
import { envMasterKeyProvider } from '../store/index.js';
import type { MasterKeyProvider } from '../store/index.js';
import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { BrowserWorker, SecretStoreAdapter } from '@zelkovajs/adapter-kit/contracts';

import { testBrowserConnections } from './browser.js';
import type { TestBrowserConnections } from './browser.js';

import { TEST_CLIENT_DOCUMENT, TEST_CLIENT_ID, requestAccessToken, testClientMetadataTransport } from './oauth.js';
import type { AccessTokenOptions, ClientMetadataDocument, TestTokens } from './oauth.js';
import { newPglite, pgliteConnection } from './pglite.js';
import { createApp } from './testing-module.js';

export interface TestInstanceOptions {
  /** The project root. The instance reads `zelkova.config.ts` there, if the file exists. The default is the current directory. */
  cwd?: string;
  /**
   * The environment of the instance, for example `ZELKOVA__SERVER__ALLOWED_ORIGINS`.
   * The default is no variable: the instance does not read `process.env`. The
   * instance sets `ZELKOVA__SERVER__PUBLIC_URL` and `ZELKOVA__SERVER__PORT` itself.
   */
  env?: Record<string, string>;
  /**
   * The directory of the console files, for example the output of `vite build`. `null`
   * serves no console. Without this option, the settings `console.enabled` and
   * `console.root` decide, as on a deployed instance.
   */
  consoleRoot?: string | null;
  /**
   * More Client ID Metadata Documents for the in-process transport. Each `client_id` is
   * an HTTPS URL on a host under `.test`. The instance always serves the document of
   * `TEST_CLIENT_ID`.
   */
  clientMetadataDocuments?: ClientMetadataDocument[];
  /**
   * The key provider of the system store, for example `gcp-kms` on a fake KMS. The
   * default is the `env` provider with a new random key.
   */
  masterKeyProvider?: MasterKeyProvider;
  /**
   * The secret store of the instance. The default is `fakeSecretStore()` with no
   * values. A test puts a value in the fake, and puts the reference with
   * `PUT /v1/admin/secrets/{name}`. Process variables have no effect on it.
   */
  secretStore?: SecretStoreAdapter;
  /**
   * Milestone 7 (#418): the browser worker of the browser adapters, for example
   * `startTestWorker()` of `@zelkovajs/adapter-browser/testing`. The instance sets
   * `browser.workerUrl` and the worker secret from it.
   */
  browserWorker?: BrowserWorker;
}

export interface TestInstance {
  /** The public URL, for example `http://localhost:41234`. A browser opens the console here. */
  readonly url: string;
  /** The started application. `app.modules()` gives the modules, for example `identity` to invite an owner. */
  readonly app: StartedApplication;
  /** The client ID of the OAuth test client: `https://clients.zelkova.test/test-client.json`. */
  readonly clientId: string;
  /**
   * Gets an access token for `<url>/mcp` or `<url>/v1` through the OAuth flow over HTTP:
   * authorize, sign-in, consent and token. The account must be active and have a password.
   * The flow reads no network outside the instance.
   */
  accessToken(options: AccessTokenOptions): Promise<TestTokens>;
  /** Milestone 7 (#418): seeds and changes the sessions of the browser connections. */
  readonly browser: TestBrowserConnections;
  /** Stops the application, which abandons each unfinished run, and closes the database. */
  close(): Promise<void>;
}

/**
 * Starts the application module on a free local port, with a new embedded PostgreSQL
 * and every migration. The web server serves the console and the HTTP API. The runs
 * execute in the background on the in-memory engine of decision 0001, with the system
 * clock. So a browser test of a console can use the instance as a deployed one.
 */
export async function startTestInstance(appModule: object, options: TestInstanceOptions = {}): Promise<TestInstance> {
  // A different process can take the free port before the instance listens on it. Then
  // the instance starts again on a new free port. The new start uses the same database
  // and master key, because a new PGlite takes several seconds on a busy machine (#888).
  const pg = await newPglite();
  const masterKeyProvider = options.masterKeyProvider ?? envMasterKeyProvider(randomBytes(32));
  for (let attempt = 1; ; attempt++) {
    try {
      return await startOnFreePort(appModule, options, pg, masterKeyProvider);
    } catch (error) {
      if (attempt >= PORT_ATTEMPTS || !addressInUse(error)) {
        await pg.close();
        throw error;
      }
    }
  }
}

/** The number of times that `startTestInstance` tries a free port. */
const PORT_ATTEMPTS = 3;

/** True for the startup error of a web server that cannot listen, because its port is in use. */
function addressInUse(error: unknown): boolean {
  return error instanceof StartupError && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE';
}

async function startOnFreePort(
  appModule: object,
  options: TestInstanceOptions,
  pg: PGlite,
  masterKeyProvider: MasterKeyProvider,
): Promise<TestInstance> {
  // The test never fetches a Client ID Metadata Document from the network.
  const clientMetadataFetch = testClientMetadataTransport([TEST_CLIENT_DOCUMENT, ...(options.clientMetadataDocuments ?? [])]);
  const port = await freePort();
  const url = `http://localhost:${port}`;
  const worker = options.browserWorker;
  const env = {
    ...options.env,
    ...(worker !== undefined ? { ZELKOVA__BROWSER__WORKER_URL: worker.url, ZELKOVA_BROWSER_WORKER_SECRET: worker.secret } : {}),
    ZELKOVA__SERVER__PUBLIC_URL: url,
    ZELKOVA__SERVER__PORT: String(port),
  };
  const connection = pgliteConnection(pg);
  let app: StartedApplication | undefined;
  try {
    app = await createApp(appModule, {
      cwd: options.cwd ?? process.cwd(),
      env,
      connection,
      masterKeyProvider,
      secretStore: options.secretStore ?? fakeSecretStore(),
      executor: (deps: ExecutorDeps) => memoryExecutor({ instantiate: deps.instantiate, tools: deps.tools, out: deps.out }).factory,
      ...(options.consoleRoot !== undefined ? { consoleRoot: options.consoleRoot } : {}),
      host: '127.0.0.1',
      handleSignals: false,
      // The testing module allows each registered model, as `zelkova dev` does.
      allowNewModels: true,
      clientMetadataFetch,
      ...(worker?.proxy !== undefined ? { browserWorkerProxy: worker.proxy } : {}),
      out: () => {},
    });
    await migrateApplication({
      config: app.config,
      access: { connection, masterKeyProvider, databaseUrl: null },
      // The application migrations for the system store run too, as `zelkova migrate` runs them.
      contributions: [...moduleContributions({ databaseUrl: null }), ...appContributions(moduleOptionsOf(appModule)?.migrations ?? [])],
      env: {},
      out: () => {},
    });
    await app.start();
  } catch (error) {
    await app?.stop();
    throw error;
  }
  const started = app;
  let closed = false;
  return {
    url,
    app: started,
    clientId: TEST_CLIENT_ID,
    accessToken: (tokenOptions) => requestAccessToken(url, tokenOptions),
    browser: testBrowserConnections(started.modules()!),
    async close() {
      if (closed) return;
      closed = true;
      try {
        await started.stop();
      } finally {
        await pg.close();
      }
    },
  };
}

/** A free TCP port on the loopback address. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}
