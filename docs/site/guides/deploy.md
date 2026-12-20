# Deploy an instance

This guide puts a Zelkova project on a server. An instance is one process of the
project. Two or more instances can use the same database. Run each command in the
directory of the project.

::: warning
The `env` master key provider does not start when `NODE_ENV` is `production`. A
production deployment keeps the master key in Google Cloud KMS, with the provider
`gcp-kms`. [The master key](./master-key.md) explains the rule.

The `env` secret store also does not start when `NODE_ENV` is `production`. Without
`ZELKOVA_SECRET_STORE`, a production deployment uses the `database` store.
That store keeps each secret value in the database of the instance, encrypted with the
data keys. To keep the values in 1Password, use the store `1password`.
[Secrets and connections](../concepts/secrets-and-connections.md) explains the stores.
[Read secrets from 1Password](./1password.md) shows how to set up that store.
:::

## What you need

- Docker, to build the container image. Without the image, the server needs Node.js
  24 or later.
- A PostgreSQL 16 server or later, with a database for the instance.
- A key in Google Cloud KMS for production. [Set up Google Cloud KMS](#set-up-google-cloud-kms)
  shows how to create one. For a trial deployment, a master key of 32 random bytes in
  Base64 is sufficient. [The master key](./master-key.md) shows how to make one.

Give the instance a direct connection to PostgreSQL. A transaction-mode pooler, such
as the pooled endpoint of a hosted service, does not work. The instance needs the
notifications and the session advisory locks of PostgreSQL.

## 1. Build the application

`zelkova start` runs the built entry file. It does not compile TypeScript. So
compile the project with its `build` script:

```sh
npm run build
```

The script runs `tsc -p tsconfig.build.json`. That file compiles `src/` only, so
`tsc` writes the entry file to `dist/main.js`. The tests do not go into `dist/`.

`tsc` keeps the decorator metadata, because `tsconfig.json` turns on
`experimentalDecorators` and `emitDecoratorMetadata`. Do not build with a tool on
esbuild, such as tsx. esbuild drops the decorator metadata, and the instance then
cannot start.

Check the build. The command reads the built entry file, and it needs no database:

```sh
npx zelkova check
```

The `zelkova` command comes from `@zelkovajs/cli`, a dependency of the project. So
the server needs no dev dependency. A project from `create-zelkova` 0.8 or earlier
lists `@zelkovajs/cli` under `devDependencies`. Move it to `dependencies`.

### Build the container image

`npm create zelkova` writes a `Dockerfile` and a `.dockerignore` into the project.
The image holds the build output and the production dependencies. It holds no build
tool, no dev dependency and no shell. Build it in the directory of the project:

```sh
docker build -t my-app .
```

The build stage installs the dependencies from the lockfile of the project, with
npm, pnpm or yarn. Then it runs the `build` script. Without a lockfile, the build
fails. So commit the lockfile with the project.

- With Yarn 2 or later, set `nodeLinker: node-modules` in `.yarnrc.yml`. The image
  needs the `node_modules` directory.
- With bun, write a build stage of your own. Keep the runtime stage.
- A project from `create-zelkova` 0.8 or earlier has no `Dockerfile`. Copy the
  `Dockerfile` and the `.dockerignore` from a new project.

<<< ../../../packages/create-zelkova/template/Dockerfile{dockerfile}

The runtime stage copies `package.json`, `dist/`, each `zelkova*.config.ts` file and
the production `node_modules/`. Give the configuration file of the server a name in
that form, for example `zelkova.deploy.config.ts`. The image does not hold a file
with a different name. Do not put a secret in a configuration file, because the image
holds each such file.

- The process runs as the user `nonroot` (UID 65532). Root owns the files in `/app`,
  so the process cannot change its own code.
- `@swc/core` installs the native binary of the platform of the build. So build each
  platform separately, for example with `docker buildx build --platform linux/arm64`.
- The image does not set `ZELKOVA_INSTANCE_ID` or `NODE_ENV`. Set them for each
  container. [Recovery of the runs of an instance](#recovery-of-the-runs-of-an-instance)
  states how to choose the ID.
- The image has no `HEALTHCHECK`, because it has no shell. Let your platform probe
  [the health endpoints](#_5-the-health-endpoints) over HTTP.
- The image keeps the `LICENSE` and `NOTICE` files of each package. It also keeps the
  copyright file of each Debian package in `/usr/share/doc/`.

The entrypoint of the image runs the `zelkova` command, and the default command is
`start`. The image has no shell. So give a one-off command in place of `start`:

```sh
docker run --rm --env-file zelkova.env my-app migrate
docker run -d --env-file zelkova.env -p 127.0.0.1:8080:8080 my-app
```

The file `zelkova.env` holds the variables of step 2 below, one `NAME=value` line for
each variable, without `export`. Keep this file and the key file of a service account
outside the directory of the project. The build reads each file in that directory
that `.dockerignore` does not name. The same form runs `check`, `accounts create-owner`
and `keys rewrap`. The `compose.yaml` of a new project runs
the image on one server with PostgreSQL. [The private network](#the-private-network)
shows the file.

## 2. Set the environment

Each instance needs these variables:

```sh
export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@<host>:5432/<database>
export ZELKOVA_MASTER_KEY_PROVIDER=gcp-kms
export ZELKOVA_MASTER_KEY_REF=projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>
export ZELKOVA_CONFIG=zelkova.deploy.config.ts
```

The instance then uses the `database` secret store. An administrator sets each secret
value through Zelkova after the first start. To keep the values in 1Password, also set
these variables:

```sh
export ZELKOVA_SECRET_STORE=1password
export OP_SERVICE_ACCOUNT_TOKEN=<the token of the 1Password service account>
```

For a trial deployment without KMS, set `ZELKOVA_MASTER_KEY=<the master key>` in place
of the two `ZELKOVA_MASTER_KEY_` variables, and do not set `NODE_ENV=production`.

`ZELKOVA_DATABASE_URL` must be a URL that starts with `postgres:` or `postgresql:`.
The instance refuses each other form, for example `host=db dbname=zelkova` or a bare
socket path. To connect through a Unix socket, put the socket directory in the
`host` parameter:

```sh
export ZELKOVA_DATABASE_URL='postgresql://<user>@localhost/<database>?host=/var/run/postgresql'
```

The `host` parameter replaces `localhost`. The URL must hold a user name, a host
name and a database name of 1 to 63 characters, because DBOS refuses a URL without
them. So keep the user name and `localhost` in the URL. `zelkova check` and the
instance refuse the short form `postgresql:///<database>?host=/var/run/postgresql`.
The message gives the form above.

`ZELKOVA_CONFIG` is optional. It names the configuration file of the server. This is
the file of the example project:

<<< ../../../examples/monthly-sales-report/zelkova.deploy.config.ts

Write this file for your own project. Copy `zelkova.config.ts`, and change the values
for the server. Keep the keys of your project under `app`. For example, a project
from `npm create zelkova` has `app.db` and `app.model`, not `app.crm`.

Each instance has an instance ID. The default ID is the host name and 8 hex
characters from the project root. If two instances run on one host from one
directory, give each one its own `ZELKOVA_INSTANCE_ID`. An instance stops with the
exit code 2 when a different instance holds its ID.

### Set up Google Cloud KMS

The provider `gcp-kms` is in the package `@zelkovajs/key-gcp-kms`. Install it in the
project:

```sh
npm install @zelkovajs/key-gcp-kms
```

Create the key with the Google Cloud CLI. Replace `<project>` with your project ID,
and choose a location near the instances:

```sh
gcloud services enable cloudkms.googleapis.com --project <project>
gcloud kms keyrings create zelkova --location europe-west3 --project <project>
gcloud kms keys create master --keyring zelkova --location europe-west3 --purpose encryption --project <project>
```

`ZELKOVA_MASTER_KEY_REF` is then
`projects/<project>/locations/europe-west3/keyRings/zelkova/cryptoKeys/master`.

The instance gets an access token from Application Default Credentials. On Cloud Run,
GKE and Compute Engine, the service account of the instance gives the token. Elsewhere,
set `GOOGLE_APPLICATION_CREDENTIALS` to the key file of a service account. Give that
service account the role `roles/cloudkms.cryptoKeyEncrypterDecrypter` on the key:

```sh
gcloud kms keys add-iam-policy-binding master --keyring zelkova --location europe-west3 \
  --member serviceAccount:<email> --role roles/cloudkms.cryptoKeyEncrypterDecrypter --project <project>
```

Behind a proxy, also set `NODE_USE_ENV_PROXY=1`. Without it, Node.js sends the KMS calls
past `HTTPS_PROXY`, and each call fails.

Each instance calls KMS at startup, once for each data key. If KMS is not reachable,
the instance stops within 30 seconds. A running instance calls KMS for a new data key
and for the health check. [The master key](./master-key.md#when-the-key-service-stops)
states what continues while KMS is down. [The master key](./master-key.md#the-gcp-kms-provider)
states the rules for key versions.

### Recovery of the runs of an instance

Each instance writes a heartbeat to the database every `runtime.heartbeat` (default
`10s`). Each `runtime.sweepInterval` (default `10s`), the sweeper of each instance
looks for the instances that stopped or that it lost:

- An instance stopped when it set its stop time at shutdown. Step 6 below states the
  shutdown.
- An instance is lost when its last heartbeat is older than `runtime.instanceTimeout`
  (default `60s`). This occurs after a crash or a `SIGKILL`.

The sweeper then gives the unfinished runs of that instance to a live instance. The
run continues from its last finished step. Only one sweeper recovers each instance.

A lost instance can be only slow, for example after a long pause of its process. It
then still executes a run that a live instance took. When the slow instance ends its
current step, it stops that run and changes nothing in it. The live instance gives the
run its final status.

So an instance with a new ID recovers the runs of an old ID. Some platforms start the
new container before they stop the old one, for example Cloud Run and a rolling
Kubernetes deployment. On such a platform, give each container its own ID. The
default ID or one ID for each revision works. Do not give one fixed ID to all the
containers: the new container then cannot take the ID, and it stops with the exit
code 2.

If an instance restarts with the same ID, it recovers its own runs at startup. It does
not wait for the sweeper.

An instance can stop after it records a run and before the run enters the queue. Then
the sweeper of a live instance puts the run in the queue after 30 seconds. The run
executes once, also when two sweepers find it at the same time.

Each instance has one row in the `instances` table. The sweeper deletes the row of an
old instance one day after a different instance recovered it. So a new ID at each
deploy does not make the table grow without a limit.

[Environment variables](../reference/configuration.md#environment-variables) in the
reference lists each variable.

## 3. Apply the migrations

Apply the migrations before you start a new version:

```sh
npx zelkova migrate
```

With the container image, run `docker run --rm --env-file zelkova.env my-app migrate`.

The command prints each migration that it applied. If no migration is pending, it
prints `The database has no pending migrations.` The command needs
`ZELKOVA_DATABASE_URL` and the master key settings.

- `npx zelkova migrate --status` lists the applied and the pending migrations. It
  changes nothing.
- The command holds a lock while it runs. So a second `zelkova migrate` waits for
  the first one.
- If a migration is pending, an instance does not start. It stops at step 4 of the
  startup.
- The command reads the workflows of the application. It cancels each unfinished run
  of a workflow version that the new code does not have.
- The command also applies the migrations of the application.
  [Migrate an application database](./app-migrations.md) states them.
  [Change a workflow](../concepts/workflows-and-runs.md#change-a-workflow) states when
  to increase `version`.

[`zelkova migrate`](../reference/cli.md#zelkova-migrate) in the reference lists its
options.

## 4. Start the instance

```sh
npm start
```

The container image runs `zelkova start` by default.

The `start` script runs `zelkova start`. Without `--entry`, the command reads the
`main` field of `package.json`. If that field does not exist, it reads
`dist/main.js`, the entry file of the build. If you change the build output, give
the entry file: `npx zelkova start --entry <file>`.

The instance writes its log lines to standard output as JSON. If the startup fails,
the process exits:

| Exit code | Cause |
| --- | --- |
| `2` | The configuration, the application or a bootstrap variable is not valid. A different instance holds the instance ID. |
| `1` | A later step of the startup failed, for example the connection to PostgreSQL. |

[Exit codes](../reference/cli.md#exit-codes) in the reference lists the codes of each
command.

### Allow the models

A deployed instance does not use a new model until an administrator allows it. Until
then, each model call fails with `model_not_allowed`. Sign in to the console as an owner
or an administrator. Then click **Allow** for each model on the Models page at
`/admin/models`. A script can send one request for each model instead:

```sh
curl -s -b cookies.txt -X PUT -H 'Origin: <public URL>' \
  -H 'Content-Type: application/json' \
  -d '{"allowed":true}' \
  <public URL>/v1/admin/models/default
```

The request answers with the status 204. `GET /v1/admin/models` lists each model and
its setting. [Identity and roles](../concepts/identity-and-roles.md#models) explains
the setting and the permission `model:<name>`.

### The model usage records

The instance records the tokens and the cost of each model turn in PostgreSQL. The
table `model_calls` holds one row for each call to the model vendor, also for a call
that failed. The table `model_spend` holds the totals of each run, and of each
workflow and each account for each month. A turn that a run replays from its saved
result calls no vendor, so it adds no record.

The cost comes from the `price` of the model in the application module. A model
without a price costs 0, and the instance still records its tokens. Neither table
holds the instructions, the input or the reply of a model.

If a fallback model answered a call, the `model_calls` row holds its model ID in
`served_by`. If `fallbackPrices` has no price for that model, the cost uses `price`,
and `cost_estimated` is `true`. [Model budgets and usage](../concepts/model-budgets.md)
explains `fallbackPrices`.

The retention job deletes a `model_calls` row 13 months after the call. It deletes a
`model_spend` row 13 months after its last change. The budget check reads the totals,
and the usage report reads `model_calls`. [Model budgets and usage](../concepts/model-budgets.md)
explains both.

## 5. The health endpoints

The instance answers two endpoints. Neither endpoint needs a sign-in:

| Endpoint | Answers `200` when | Use |
| --- | --- | --- |
| `GET /healthz` | the process runs | the liveness check of your platform |
| `GET /readyz` | the database is healthy, no migration is pending, and the instance does not stop | the readiness check of your load balancer |

The server starts at the last step of the startup. So `/readyz` answers `200` only
after the startup completes. A key service that is not reachable does not make
`/readyz` fail, because a running instance keeps its data keys in memory. If a check fails, it answers `503`. The body names each
check:

```json
{ "status": "ready", "checks": { "store": "ok", "migrations": "ok" } }
```

## 6. Stop the instance

Send `SIGTERM` or `SIGINT` to the process. The instance then does these steps:

1. `/readyz` answers `503` at once. So the load balancer stops sending requests.
2. The server waits for the open requests. After `server.shutdownGrace` (default
   `30s`), it closes each connection that is still open.
3. The instance takes no more runs from its queues. Then it drains its runs. Each run
   continues until it waits for an answer, sleeps or ends. The drain ends when each
   run waits, sleeps or has ended, or after `runtime.shutdownGrace` (default `30s`).
   A run that waits, sleeps or is in a queue does not hold up the drain.
4. The instance stops its workflow engine. Then it stops its heartbeat, and it records
   its stop time.
5. The other modules of the instance stop, in the reverse order of the startup.

The instance writes its heartbeat during the drain. So no other instance finds it
lost and recovers its runs while it still executes them. After step 4, the sweeper of
a different instance recovers the remaining runs at its next pass. A run that waits
waits again there. A step that did not finish runs again there.

A platform can stop the process before step 4 completes. Cloud Run, for example, gives
10 seconds after `SIGTERM` by default. Then the instance records no stop time, and its
heartbeat stops with the process. The other instances find the instance lost and
recover its runs `runtime.instanceTimeout` after the stop.

`app.shutdownTimeout` (default `45s`) limits the whole shutdown. The process exits
with the code 0. If the shutdown fails or takes longer than the limit, the code is 1.
A second signal ends the process at once, with the code 1.

Give the process more time than `app.shutdownTimeout` before your platform sends
`SIGKILL`.

## 7. Export the metrics

The instance exports OpenTelemetry metrics through OTLP over HTTP. Set
`telemetry.otlpEndpoint` to the base URL of your collector, as the file above does.
The instance then sends the metrics to `<otlpEndpoint>/v1/metrics` each
`telemetry.interval` (default `30s`). Without `telemetry.otlpEndpoint`, the instance
exports nothing.

| Metric | What it counts |
| --- | --- |
| `zelkova.runs` | the runs that are queued, running and waiting |
| `zelkova.runs.finished` | the finished runs, by outcome |
| `zelkova.queue.oldest_seconds` | the age of the oldest queued run |
| `zelkova.steps.retries` | the step retries, by workflow |
| `zelkova.model.cost_usd` and `zelkova.model.tokens` | the model spend and the tokens, by model |
| `zelkova.adapters.available` | 1 or 0 for each data, storage and model adapter |
| `zelkova.logs.dropped` | the log entries that the logger dropped from a full buffer |
| `zelkova.http.requests` | the requests and their durations, by method, route pattern and status |

The labels of a metric never hold an account ID, a run ID or the data of your
organization. This version exports no traces.

### Collector headers

A collector can need a header, such as an auth token. A header can hold a secret, so
no setting holds it. Give the headers in the environment:

```sh
export OTEL_EXPORTER_OTLP_HEADERS='authorization=Bearer%20<token>'
```

- Write each header as `name=value`. Put a comma between two headers.
- The exporter decodes each value as a URL component. So write a space as `%20`.
- `OTEL_EXPORTER_OTLP_METRICS_HEADERS` gives the headers of the metrics only. If
  both variables set one header, this variable wins.

The exporter reads the two variables once, at startup. `zelkova config` prints
`<secret>` in place of their values.

## 8. Run a browser worker

An application with a browser adapter of `@zelkovajs/adapter-browser` needs a browser
worker. The worker is a separate container with Node.js and the Chromium of Playwright.
The instances connect to it over WebSocket. Without `browser.workerUrl`, an
instance with a browser adapter stops at startup with the exit code 2.

Build the image from the installed package:

```sh
docker build -t zelkova-browser-worker node_modules/@zelkovajs/adapter-browser/worker
```

The image supports `linux/amd64` and `linux/arm64`. The release workflow tests it on
both platforms. Build it on a computer of the target platform, or use
`docker buildx build --platform`.

Make a worker secret of 32 random bytes as hex:

```sh
openssl rand -hex 32
```

Give the same secret to the worker container and to each instance, in the variable
`ZELKOVA_BROWSER_WORKER_SECRET`. Use the secret manager of your platform for it. The
secret store of Zelkova cannot give it, because the worker starts without Zelkova.
`zelkova config` prints `<secret>` in place of the value.

Set `browser.workerUrl` on each instance, for example `ws://browser-worker:3000/`.
An instance with `browser.workerUrl` and no secret stops at startup with the exit
code 2.

### The private network

Put the worker on a private network with the instances. Publish no port of the worker.

- A gate in the container accepts only a WebSocket connection with the worker secret.
  Each other request gets `401` or `404`.
- The gate chooses the browser and its launch options. A client cannot change them.
- A filter proxy in the container passes on only the requests to the allowed origins
  of a browser connection.
- Chromium in the worker sends no WebRTC traffic past that proxy.
- The gate and Chromium run as two different users. A Chromium process cannot read
  the worker secret.

A process on the Docker host can reach a container on a private network. So keep the
secret also on a single host.

Do not put the worker on the network of PostgreSQL. The worker opens websites, so it
must not reach the database.

`compose.yaml` of a new project shows two private networks. The instance and
PostgreSQL share the network `private`. The instance and the worker share the network
`browser`. Only the instance publishes a port, on `127.0.0.1`:

<<< ../../../packages/create-zelkova/template/compose.yaml{yaml}

### TLS between the instance and the worker

The gate has no TLS. With a `ws:` URL, the worker secret and each stored session go
to the worker in clear text.

A `ws:` URL is safe in two cases:

- The worker is on the same computer as the instance, at a loopback host such as
  `127.0.0.1` or `localhost`.
- The worker is on a private network that no other host and no other tenant shares.
  The container network of one host is an example.

For a `ws:` URL of a host that is not a loopback host, the instance writes one
warning to its log at startup. The instance still starts. No setting hides the
warning, so read it against the two cases above.

On each other network, use a `wss:` URL:

1. Put a reverse proxy in front of the gate. The proxy ends TLS, and it passes each
   connection on to port 3000 of the worker.
2. Configure the proxy to pass on the WebSocket upgrade and each request header. The
   gate reads the `Authorization` header.
3. Keep the proxy and the worker on one computer, or on one private network.
4. Give the proxy a certificate that Node.js on the instance trusts.
5. Set `browser.workerUrl` to the proxy, for example `wss://browser-worker.example.com/`.

The worker secret stays the same. The instance sends it through the TLS connection.

### The Chromium sandbox and the users of the container

Chromium in the worker runs with its sandbox only if the container allows a user
namespace. The default seccomp profile of Docker refuses a user namespace. So give
the container the seccomp profile `seccomp.json` of the worker directory:

```sh
docker run --security-opt seccomp=node_modules/@zelkovajs/adapter-browser/worker/seccomp.json ...
```

The profile is the default profile of Docker with one more rule. The rule lets a
process make a user namespace.

If Chromium cannot run with its sandbox, the worker stops at its start with the exit
code 2. Its message names the seccomp profile and the variable
`ZELKOVA_WORKER_ALLOW_NO_SANDBOX`.

- Some platforms permit no custom seccomp profile. There, set
  `ZELKOVA_WORKER_ALLOW_NO_SANDBOX` to `1` on the worker container. The worker then
  starts without the sandbox, and it writes a warning at its start.
- Without the sandbox, a harmful page that breaks out of Chromium runs as the user
  `pwuser` in the container. The two users below are then the only layer of defense.
- The container must start as root, the default user of the image. Do not set a
  different user, for example with `docker run --user`.
- The worker starts Chromium as the user `pwuser`. Then the worker becomes the user
  `gate`. So a Chromium process cannot read the worker secret.
- The container needs the capabilities `SETUID` and `SETGID`, and the sandbox needs
  `SYS_CHROOT`. Docker gives them by default. If you remove all capabilities, add
  these three again.

### Memory and the init process

- Give the worker 2 GiB of memory and a shared memory of 1 GiB. Chromium needs the
  shared memory. One browser context with one page took about 25 MiB in a test.
- The image starts its own init process, `tini`. It collects the ended Chromium
  processes. So `docker run --init` and `init: true` in Compose are not necessary.
- `maxContexts` of each browser connection limits the live contexts on the worker.

### The health check

The image has a `HEALTHCHECK`. Every 5 seconds, it sends a plain GET to the gate
and expects `404`. The check holds no secret, and it starts no browser.

- `docker inspect` shows `healthy` when the worker accepts connections.
- A worker whose gate does not answer becomes `unhealthy` after three failed checks.
- In `compose.yaml`, the instance starts after the worker is healthy. It uses
  `depends_on` with `condition: service_healthy`.

Docker restarts no unhealthy container itself. Let your platform replace it.

### The version rule

The worker and `@zelkovajs/adapter-browser` must use the same minor version of
Playwright. A different minor version fails each connection with the status `428`.
So build the image again from the package after each upgrade of the package. Then
restart the worker.

### A restart of the worker

A restart of the worker ends each browser operation in progress. The operation fails
with `source_unavailable`, and its step tries again. The instance continues, and it
connects again at the next operation. So restart the worker at any time, for example
with a restart policy of your platform.

### The connection to the worker

Each instance keeps one WebSocket connection to the worker. All browser adapters of
the instance share it. The first browser call opens the connection.

- Without `browser.workerIdleTimeout`, the connection stays open until the instance
  stops.
- With `browser.workerIdleTimeout`, the instance closes the connection after that time
  with no call. A call is a browser operation, a session check or an open login view.
  The next call opens a new connection.
- With `browser.workerMaxAge`, a new call after that age of the connection opens a new
  connection. The old connection stays open for the calls and the login views that
  use it, and it closes after the last of them. Without the setting, the connection
  has no maximum age.
- If the connection closes just before a call opens its browser context, the call
  connects again once. No work of the call started, so the call does not fail.
- `browser.workerConnectTimeout` limits each connect. The default is `30s`. A connect
  that takes longer fails with `source_unavailable`, and the step tries again.
- The same time limits the wait for a new browser context. A platform can end the
  connection without a close, and the worker then never answers. At the limit, the
  call closes that connection and connects again once. If the new connection does not
  answer either, the call fails with `source_unavailable`, and the step tries again.
- The close at that limit ends each call on the same connection. So do not set a low
  `browser.workerConnectTimeout` for a slow worker.

### A worker on a serverless platform

A serverless platform, for example Cloud Run, counts the open WebSocket as one request
in progress. Read these points before you put the worker on such a platform.

- The platform does not stop the worker while the connection is open. So the worker
  scales to zero only with `browser.workerIdleTimeout`.
- One instance sends all its browser work through one connection. The platform then
  starts no second worker for one instance.
- Cloud Run ends a request after 60 minutes at most. It then closes the connection.
  A browser operation in progress fails with `source_unavailable`, and its step tries
  again.
- Set `browser.workerMaxAge` below the request timeout of the platform. Keep a margin
  for the longest browser operation and the longest login view. For example, with a
  timeout of 60 minutes and a `browser.loginViewTimeout` of `10m`, set `45m`.
- After a scale to zero, the next connect waits for the start of the worker.
  Chromium can need more than `30s` to start. If the first connect fails, set a longer
  `browser.workerConnectTimeout`.
- Each scheduled session check of a browser connection opens the connection. So the
  check schedules wake the worker, and they set the lowest cost of a worker that
  scales to zero.

### The local worker of `zelkova dev`

`zelkova dev` starts a local worker in Docker when three conditions are true. The
project depends on `@zelkovajs/adapter-browser`, the application module of the entry
has a browser adapter, and the configuration has no `browser.workerUrl`. For a module
without a browser adapter, the command needs no Docker. The command reads the module
at its start. So restart it after you add a browser adapter.
The command builds the image, and it writes a new secret to
`.zelkova/browser-worker.secret`. It publishes the worker port on `127.0.0.1` only.
It gives the container the seccomp profile of the package, so Chromium runs with its
sandbox. If your computer still refuses a user namespace, the worker stops. Then set
`ZELKOVA_WORKER_ALLOW_NO_SANDBOX` to `1` in the environment of `zelkova dev`. The
command gives that variable to the container.
At its end, it stops the worker. Without Docker, the command stops and tells you to
install Docker.

## Upgrade to a new version

The migrations of a version stay compatible with the version before it. So the old
instances can run on the new schema for a short time. Upgrade in this order:

1. Build the new version.
2. Run `npx zelkova migrate` once, while the old instances run. With the container
   image, run `migrate` of the new image as a one-off container.
3. Replace the instances one at a time with the new build. Before the next
   replacement, wait until `/readyz` of the new instance answers `200`.

### The runs during a rolling upgrade

The runs continue while the instances restart, also the runs that wait for an
approval.

- `zelkova migrate` cancels each unfinished run of a workflow version that the new
  code does not have. Each other run continues.
- A run that waits for a person keeps its wait. The answer of the person resumes the
  run on a live instance.
- At the stop of an instance, a different instance recovers its unfinished runs. An
  instance that restarts with the same ID recovers its own runs at its start.
  [Recovery of the runs of an instance](#recovery-of-the-runs-of-an-instance) states
  both cases.
- During the upgrade, an old instance can still accept a run at the old version. The
  sweeper of a new instance then cancels that run with the reason `upgrade`.

[Change a workflow](../concepts/workflows-and-runs.md#change-a-workflow) states when a
change needs a new workflow version.

### A rollback

A rollback replaces the new instances with the old build. Then run `zelkova migrate`
of the old build once.

A run of a newer workflow version waits in a queue that no old instance reads. The
command of the old build cancels each such run with the reason `upgrade`. It accepts
the applied migrations that the old build does not know. The old build runs on the
new schema, because each migration stays compatible with the version before it.

### One instance

With one instance, a replacement means a short stop. If the new instance has the ID of
the old instance, it recovers each unfinished run at its start. A Compose file with a
fixed `ZELKOVA_INSTANCE_ID` gives it that ID.
[Arrangement B](./arrangement-b.md#upgrade-to-a-new-version) shows the commands.

### Upgrade from version 0.8: the secret store

Version 0.8 keeps each secret value encrypted in its own database, in the table
`secrets`. The `database` secret store of later versions reads these values as they
are. So with the `database` store, the upgrade copies no value:

1. Remove the setting `store.secretCacheTtl` from each configuration file. Later
   versions refuse it.
2. Run `npx zelkova migrate` once. The migration adds the tables `secret_refs` and
   `internal_keys`. It gives each secret of version 0.8 a reference, its own name.
3. Restart the instances with the new build. Do not set `ZELKOVA_SECRET_STORE`. Each
   new instance reads the values of version 0.8 at its start.
4. After the last old instance stops, run `npx zelkova migrate` again. An old
   instance can add a new secret during the restart, and this run gives it a
   reference.

With a store outside Zelkova, Zelkova only reads the store. So Zelkova cannot copy a
value to that store. You copy each value:

1. Before the upgrade, put each credential in the secret store. Take each value from
   its source, or issue a new credential there. `GET /v1/admin/secrets` of version
   0.8 lists the names.
2. If you have no copy of a value, run `npx zelkova secrets export --out <file>`. The
   command writes the stored values to a new file with the mode `0600`. Copy each
   value to the secret store. Then delete the file.
3. Remove the setting `store.secretCacheTtl` from each configuration file. Later
   versions refuse it.
4. Run `npx zelkova migrate` once. The migration adds the tables `secret_refs` and
   `internal_keys`. It copies the two internal keys of version 0.8 with their values,
   so each session stays valid. It also gives each secret its name as its reference.
   The 1Password store refuses that reference, so the adapter of the secret stays
   unavailable until step 6.
5. Restart the instances with the new build, `ZELKOVA_SECRET_STORE=1password` and
   `OP_SERVICE_ACCOUNT_TOKEN`.
6. Set the reference of each secret with `PUT /v1/admin/secrets/<name>` and the body
   `{ "kind": "...", "ref": "op://..." }`. An instance of version 0.8 refuses this
   body, so wait until the last old instance stops.
7. Run `npx zelkova secrets purge`. The command deletes each credential from the
   table `secrets`. It refuses while a credential has no 1Password reference.

Between steps 5 and 6, each adapter and each model that needs a secret is
unavailable. Each operation and each model call then fails with `source_unavailable`,
and its step tries again. So plan a short window for the upgrade, and do step 6
immediately after the restart.

A backup from before step 7 still holds the credentials. Rotate each credential that
such a backup can expose.

To move later from the `database` store to 1Password, do steps 1, 2 and 5 to 7. Do
not run `zelkova migrate`. To move from 1Password to the `database` store, restart the
instances without `ZELKOVA_SECRET_STORE`. Then set the value of each secret on the
Secrets page of the console, or with `PUT /v1/admin/secrets/<name>` and the body
`{ "kind": "...", "value": "..." }`. Until
then, each adapter whose secret has no value is unavailable.

### Upgrade from version 0.8 or earlier: the second factor

Later versions require a passkey or an authenticator app (TOTP) for each owner and
administrator. The setting `identity.requireMfaForAdmins` turns this rule on, and its
default is `true`. [A second factor for administrators](../concepts/identity-and-roles.md#a-second-factor-for-administrators)
states the rule.

At each start, an instance with the rule on ends each session of an owner or an
administrator with no factor. So after the upgrade, such a person signs in again and
adds a factor at `/enroll`. The admin log records an `account.end-sessions` entry for
each person.

To keep these sessions, do these steps before the upgrade:

1. Upgrade with `identity.requireMfaForAdmins` set to `false`.
2. Tell each owner and administrator to add a passkey or an authenticator app on
   **My account**.
3. Set `identity.requireMfaForAdmins` to `true`, and restart the instances.

In a rolling restart, an instance of the old version can still start a session with
a password only. The next start of an instance ends that session. If an old instance
ran after the last start, restart one instance again.

### Upgrade from version 0.6 or earlier

Version 0.6 and earlier did not check two things before a model call: the allowed
setting of the model, and the permission `model:<name>` of the caller. Later versions
check both before each model turn. After the upgrade, each model starts as "not
allowed".

Before the upgrade, check the roles file. Each role of a person who starts a workflow
with a model call must grant `model:<name>`. Then do these steps:

1. Run `npx zelkova migrate` once. The migration adds the table `model_settings`.
2. Restart the instances with the new build.
3. Allow each model with `PUT /v1/admin/models/<name>`.
   [Allow the models](#allow-the-models) shows the request.

Between steps 2 and 3, each model call fails with `model_not_allowed`, and its run
fails. So do step 3 immediately after the first instance starts.

## Next steps

- [Configuration](./configuration.md) explains each layer of the configuration.
- [The master key](./master-key.md) explains the master key and its rotation.
- [Arrangement A](./arrangement-a.md) and [arrangement B](./arrangement-b.md) state
  the steps of an operator who runs Zelkova for an organization.
- [Backup and restore](./backup-and-restore.md) states the backup of the database and
  the restore steps.
