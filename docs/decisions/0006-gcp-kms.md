# 0006. Google Cloud KMS as a key provider adapter

- Issue: #477
- Date: 2026-12-07
- Status: decided. The automated checks passed on 2026-12-07. The manual run against a
  real Cloud KMS key passed on 2026-12-09 with the sketch, and again with the package
  `@zelkovajs/key-gcp-kms` (#552).

## Question

Milestone 5 keeps the master key in Google Cloud KMS. The user decided on 2026-12-07
that the key provider is an adapter kind in `@zelkovajs/adapter-kit`. How does a key
provider adapter on the kit keep the master key in Cloud KMS?

1. The key provider contract in the kit. How does the application select a key
   provider adapter? How does the core get it before the store opens?
2. The client: `@google-cloud/kms`, or the REST API with `fetch`.
3. Authentication with Application Default Credentials (ADC), and the value of
   `ZELKOVA_MASTER_KEY_REF`.
4. Encrypt and decrypt of a data key, and a new key version in KMS.
5. `zelkova keys rewrap` from `env` to `gcp-kms`, and from one KMS key to another.
6. Timeouts and retries, startup and the health check when KMS is not reachable.
7. Tests: a fake provider for the automated tests, and the manual check.

## Result

| Check | Result |
| --- | --- |
| 1. The contract | **The environment selects the provider.** The kit holds the `KeyProvider` contract and the `KeyProviderModule` contract. The core maps `gcp-kms` to `@zelkovajs/key-gcp-kms` and imports that package from the project root. The core keeps the `env` provider. |
| 2. The client | **`google-auth-library` 11.3.4 and `fetch`.** It installs 23 packages and 11.0 MB. `@google-cloud/kms` 6.4.0 installs 71 packages and 32.5 MB. |
| 3. ADC and the key reference | **Pass** for the metadata server path, with the fake. **Pass** for the `gcloud` path, with a real key (part `8a`). No run covered the key file path. `ZELKOVA_MASTER_KEY_REF` holds the resource name of the CryptoKey, with no key version. |
| 4. Encrypt, decrypt and a new key version | **Pass** with the fake and with a real key. A new primary version does not change `master_key_ref`. An old wrap still unwraps while its version stays enabled. KMS applies a new primary version and a disabled version some minutes after the change. |
| 5. `zelkova keys rewrap` | **Pass** with the fake. `rewrapDataKeys` of the core needs no change. |
| 6. Timeouts, retries, startup and health | **Pass** with the fake. 10 seconds for each attempt, 4 attempts, 30 seconds for all attempts of one call. Startup then exits. The health probe uses one attempt. |
| 7. Tests | **An in-process fake provider** for the tests of the core, and a fake KMS over HTTP for the tests of the package. |
| 8. The manual run against a real KMS key | **Pass** on 2026-12-09, with the sketch of the trial. Part `8i` passed after a wait of 2 minutes. Part `8h` found a defect in the check of the trial. The part "The manual run" below states the results. **Pass** on 2026-12-09 with the package `@zelkovajs/key-gcp-kms` 0.8.0 (#552). Each part passed at the first run. The part "The manual run with the package" below states the results. |

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `google-auth-library` | 11.3.4 (installed) | Apache-2.0 |
| `gaxios` | 8.3.3 (installed, a dependency) | Apache-2.0 |
| `gcp-metadata` | 9.2.3 (installed, a dependency) | Apache-2.0 |
| `@google-cloud/kms` | 6.4.0 (measured only, not used) | Apache-2.0 |
| `google-gax` | 6.17.0 (a dependency of `@google-cloud/kms`) | Apache-2.0 |
| `@grpc/grpc-js` | 1.14.7 (a dependency of `@google-cloud/kms`) | Apache-2.0 |
| Cloud KMS REST API | v1 | |
| Node.js | v24.23.0 | MIT |

The manual run used the same versions. It installed the trial from its lockfile.

The trial installs 23 packages: MIT (17), Apache-2.0 (5) and BSD-3-Clause (1). The
BSD package is `buffer-equal-constant-time`. `@google-cloud/kms` installs 71 packages:
MIT (41), Apache-2.0 (12), BSD-3-Clause (11) and ISC (7). The sizes count the files in
`node_modules/.pnpm` of a clean install with pnpm 11.28.5.

## The trial

The trial is in `trials/0006-gcp-kms/`. It has its own `package.json` and its own
lockfile, outside the pnpm workspace.

- `key-gcp-kms.mjs` is a sketch of `@zelkovajs/key-gcp-kms`.
- `load-provider.mjs` is a sketch of the code in the core that finds the provider.
- `fake-kms.mjs` answers `:encrypt` and `:decrypt` of the KMS REST API, and the token
  path of the metadata server. Google gives no emulator for Cloud KMS.
- `checks.mjs` does checks 1 to 8. It needs no network and no secret. Check 8 runs
  `manual.mjs` against the fake KMS.
- `manual.mjs` does check 8 against a real key. A person runs it. It tests the sketch,
  or the package with `TRIAL_PROVIDER=package`.
- `README.md` states the steps of the manual run.

Checks 5 and 7 run the rules of `loadDataKeys` and `rewrapDataKeys` on rows in memory.
The trial does not import the core. #486 runs the same cases on the real store.

## Evidence

`node checks.mjs` gave 37 `PASS` lines, 1 `INFO` line and `RESULT: all checks
passed`. In these lines, `<key A>` is
`projects/trial/locations/europe-west3/keyRings/zelkova/cryptoKeys/master-a`, and
`<key B>` is the same name with `master-b`.

```text
PASS check 1: a plain import() from a module outside the project does not see a package of the project "ERR_MODULE_NOT_FOUND"
PASS check 1: the loader resolves @zelkovajs/key-gcp-kms from the project root, and creates the provider {"id":"gcp-kms","keyRef":"<key A>"}
PASS check 1: create() connects to nothing 0
PASS check 1: the same loader reads the ZELKOVA_NEW_MASTER_KEY variables of keys rewrap
PASS check 1: the default provider env stays in the core, and imports no package
PASS check 1: without the package, the error names the package and the install command "ZELKOVA_MASTER_KEY_PROVIDER is \"gcp-kms\", but the project has no package @zelkovajs/key-gcp-kms. Install it: pnpm add @zelkovajs/key-gcp-kms"
PASS check 1: a provider with no package (aws-kms) gets "not known" "ZELKOVA_MASTER_KEY_PROVIDER \"aws-kms\" is not known. Use env or gcp-kms."
PASS check 1: a missing ZELKOVA_MASTER_KEY_REF fails before any KMS call "ZELKOVA_MASTER_KEY_REF is missing. Give the resource name of the KMS key."
PASS check 2: the provider imports only google-auth-library, and calls KMS with fetch ["google-auth-library"]
INFO check 2: google-auth-library {"version":"11.3.4","license":"Apache-2.0","packages":23,"bytes":11017688}
PASS check 3: ADC gets a token from the metadata server, with the cloudkms scope, and KMS accepts it {"tokenRequests":1,"scope":"https://www.googleapis.com/auth/cloudkms"}
PASS check 3: google-auth-library keeps the token for the next call 1
PASS check 3: ZELKOVA_MASTER_KEY_REF holds the CryptoKey name; a key version and a different form fail {"version":"ZELKOVA_MASTER_KEY_REF names a key version. Give the key without \"/cryptoKeyVersions/...\": KMS then encrypts with the primary version.","other":"ZELKOVA_MASTER_KEY_REF is not the resource name of a KMS key. Use projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>."}
PASS check 4: crc32c("123456789") is 0xe3069283
PASS check 4: wrap and unwrap give the data key back; encrypt names the key version it used {"version":"<key A>/cryptoKeyVersions/1","usedPrimary":true}
PASS check 4: a CRC32C mismatch in the response is retryable, and the second attempt succeeds {"attempts":2}
PASS check 4: after a new primary version, an old wrap still unwraps; usedPrimary is false {"usedPrimary":false}
PASS check 4: a new wrap uses the new primary version; keyRef does not change, so master_key_ref still matches {"version":"<key A>/cryptoKeyVersions/2"}
PASS check 4: a disabled old version fails at once (FAILED_PRECONDITION), with no retry "Google Cloud KMS decrypt on <key A> failed: HTTP 400 FAILED_PRECONDITION: <key A>/cryptoKeyVersions/1 is not enabled, current state is: DISABLED."
PASS check 5: rewrap env -> gcp-kms; the instance then loads each data key with gcp-kms {"rewrapped":["dk_1","dk_2"],"alreadyRewrapped":[]}
PASS check 5: an instance that still has the env key refuses to start "The data key dk_1 uses the master key gcp-kms <key A>, but this instance has env sha256:10a962ac54c3f592."
PASS check 5: rewrap from one KMS key to another {"rewrapped":["dk_1","dk_2"],"alreadyRewrapped":[]}
PASS check 5: a second run changes nothing {"rewrapped":[],"alreadyRewrapped":["dk_1","dk_2"]}
PASS check 5: the same KMS key as old and new key fails, also after a new key version "The new master key is the same as the old master key."
PASS check 5: a rewrap to a key without permission fails with the IAM role in the message, and changes no row "Google Cloud KMS encrypt on <key A> failed: HTTP 403 PERMISSION_DENIED: Permission 'cloudkms.cryptoKeyVersions.useToEncrypt' denied on resource '<key A>' (or it may not exist). Give the service account the role roles/cloudkms.cryptoKeyEncrypterDecrypter on the key."
PASS check 6: two 503 answers, then a success on the third attempt {"attempts":3}
PASS check 6: a reset connection is retryable {"attempts":2}
PASS check 6: a KMS that does not answer: each attempt times out, and the call fails after 3 attempts {"ms":639,"message":"Google Cloud KMS decrypt on <key A> failed: no answer in 200 ms"}
PASS check 6: all attempts of one call end within deadlineMs {"ms":501,"attempts":3}
PASS check 6: a token request with no answer times out within timeoutMs, and the next attempt succeeds {"attempts":2}
PASS check 6: the deadline also bounds the token requests of ADC {"ms":501,"attempts":3}
PASS check 6: missing credentials are not retried "Google Cloud KMS: Application Default Credentials gave no access token: Could not load the default credentials."
PASS check 6: PERMISSION_DENIED is not retried {"attempts":1}
PASS check 6: startup with KMS not reachable fails after the retries; the message names the key and the cause "Google Cloud KMS decrypt on <key A> failed: fetch failed (ECONNREFUSED)"
PASS check 6: the health probe gives ok while KMS answers
PASS check 6: the health probe gives unavailable after one failed attempt, and does not retry "unavailable"
PASS check 6: the health probe gives unavailable for an unreachable KMS
PASS check 7: a fake provider gives rewrap env -> fake -> fake and an unreachable key service, with no network
RESULT: all checks passed
```

## Check 1: the key provider contract

The kit gets two contracts in `@zelkovajs/adapter-kit/contracts`. `KeyProvider` is
the `MasterKeyProvider` of the core, with one optional method for the health check:

```ts
export interface KeyProvider {
  readonly id: string;              // the value of ZELKOVA_MASTER_KEY_PROVIDER, e.g. 'gcp-kms'
  readonly keyRef: string;          // e.g. the resource name of the KMS key
  wrap(dataKey: Buffer): Promise<Buffer>;
  unwrap(wrapped: Buffer): Promise<Buffer>;
  check?(): Promise<'ok' | 'unavailable'>; // one probe of the key service
}

/** What a key provider package exports as `keyProvider`. */
export interface KeyProviderModule {
  readonly kind: string;            // e.g. 'gcp-kms'
  create(settings: { keyRef: string | undefined; setting: string }): KeyProvider; // connects to nothing
}
```

The core imports both types from the kit, as it does for the other adapter kinds.
The core keeps `envMasterKeyProvider` for development and tests.

**The environment selects the provider, not the application module.** The store
opens at startup step 4 of `Zelkova.create`. It also opens in `zelkova migrate`,
`zelkova migrate --status`, `zelkova keys rewrap` and `zelkova accounts create-owner`.
These commands call `bootstrap` in `packages/cli/src/store.ts`, which reads only the
configuration and the environment. `zelkova migrate --status` and `zelkova keys
rewrap` read no application module. `zelkova keys rewrap` also needs two providers.
The specification, section "System store", part 6, already puts the master key settings in the
environment.

**The core finds the package from the project root.** The core holds a map from each
provider ID to its package: `gcp-kms` to `@zelkovajs/key-gcp-kms`. The core does not
depend on the package, so pnpm does not link the package into the dependencies of
the core. A plain `import()` in the core then does not find it. Check 1 shows only
that a module outside the project cannot import it. So the core resolves the package with
`createRequire(join(cwd, 'package.json')).resolve(name)`, and imports the file.

- The package must export a `default` condition. `createRequire` does not match an
  `import` condition alone.
- If the project lacks the package, the message names the package and the command
  `pnpm add @zelkovajs/key-gcp-kms`.
- `create` reads `ZELKOVA_MASTER_KEY_REF` and connects to nothing. The first KMS call
  is the first unwrap at startup step 4.
- The same loader reads the `ZELKOVA_NEW_MASTER_KEY` variables of `zelkova keys
  rewrap`.
- `CreateOptions.masterKeyProvider` stays. A test gives a fake provider with it.

The loader imports a module, so `readStoreEnvironment`, `readNewMasterKeyProvider`
and `storeAccess` become `async`. Their callers in `packages/cli` and in
`Zelkova.create` then change too.

A third-party provider is out of scope. A later change can accept a package name in
`ZELKOVA_MASTER_KEY_PROVIDER`.

## Check 2: the client

The provider calls two REST methods: `POST /v1/<key>:encrypt` and
`POST /v1/<key>:decrypt`. `fetch` of Node.js 24 sends them. The provider needs an
access token from ADC. ADC has four kinds of credentials: a key file, the `gcloud`
file, the metadata server and workload identity federation. `google-auth-library`
reads all of them, so the package does not write its own ADC code.

`@google-cloud/kms` sends the same calls over gRPC with `google-gax`. It installs three
times the size, and it adds `@grpc/grpc-js` and `protobufjs`. It gives no feature that
the provider needs.

Of the 11.0 MB of `google-auth-library`, 8.8 MB is `web-streams-polyfill`. `node-fetch`
pulls it in through `gaxios`. Node.js 24 does not need it, but pnpm installs it.

Only `@zelkovajs/key-gcp-kms` depends on `google-auth-library`. The core does not.

Without `NODE_USE_ENV_PROXY=1`, the built-in `fetch` of Node.js 24 ignores
`HTTPS_PROXY`. `google-auth-library` sends the token request through `gaxios`, and `gaxios`
reads `HTTPS_PROXY`. So behind a proxy, ADC can get a token, but each KMS call fails.
The package must support a proxy. It can send the KMS call through `auth.request` of
the library, or it can document `NODE_USE_ENV_PROXY`.

## Check 3: ADC and the value of `ZELKOVA_MASTER_KEY_REF`

`google-auth-library` looks for credentials in this order:

1. The file in `GOOGLE_APPLICATION_CREDENTIALS`, for example a service account key.
2. The file of `gcloud auth application-default login`, in `CLOUDSDK_CONFIG` or
   `~/.config/gcloud/`.
3. The metadata server of Compute Engine, Cloud Run and GKE.

The provider asks for the scope `https://www.googleapis.com/auth/cloudkms`. The
library keeps the token until it expires, so each KMS call does not get a new token.

Check 3 covers only the metadata server path. `GCE_METADATA_HOST` points the library
at the fake. The library sends the token request of a key file and of the `gcloud` file to the
fixed URL `https://oauth2.googleapis.com/token`. So the fake cannot answer it,
and the manual run covers those two paths (part `8a`).

`ZELKOVA_MASTER_KEY_REF` holds the resource name of the CryptoKey:
`projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>`. The
provider refuses a name with `/cryptoKeyVersions/`. KMS encrypts with the primary
version of the key, and decrypt accepts only the key name. The provider refuses each
other form, for example an AWS ARN.

The credentials need the role `roles/cloudkms.cryptoKeyEncrypterDecrypter` on the key.
That role has encrypt and decrypt only. For a key that the credentials cannot use, KMS
gives `PERMISSION_DENIED`, and the message of the provider names the role.

## Check 4: encrypt, decrypt and a new key version

`wrap` sends the data key with `additionalAuthenticatedData`. The value is
`zelkova|data_keys|wrapped_key`, the same as the `env` provider. KMS needs the same
value at decrypt, so the value must never change.

The provider also sends the CRC32C of each input, as Google recommends. It checks
`verifiedPlaintextCrc32c`, `verifiedAdditionalAuthenticatedDataCrc32c` and the CRC32C
of each output. A mismatch is retryable. Node.js has no CRC32C, so the provider has a
table of 256 entries and 4 lines of code.

A new primary version in KMS, by hand or by automatic rotation, does not change
`keyRef`. So `master_key_ref` still matches, and the instance starts. The ciphertext
names its key version, so decrypt finds the old version. For an old version, the
decrypt response of real KMS has no `usedPrimary` field. The JSON form of KMS leaves
out a field that is false.

KMS does not encrypt the old data keys again with the new version. A data key stays
on its old version until a rewrap. So an old key version must stay enabled while a
data key uses it. A disabled version gives `FAILED_PRECONDITION`, and the instance
cannot start. A destroyed version loses each data key on it, and each row with it.

`zelkova keys rewrap` refuses the same provider and key as old and new key. So the
command cannot move the data keys to the new primary version. The specification can leave that
out: an old version that stays enabled is safe.

## Check 5: `zelkova keys rewrap`

`rewrapDataKeys` in `packages/core/src/store/data-keys.ts` needs no change. It reads
only `id`, `keyRef`, `wrap` and `unwrap`.

- From `env` to `gcp-kms`: the old key in `ZELKOVA_MASTER_KEY`, and the new key in
  `ZELKOVA_NEW_MASTER_KEY_PROVIDER=gcp-kms` and `ZELKOVA_NEW_MASTER_KEY_REF`.
- From key A to key B: `ZELKOVA_MASTER_KEY_PROVIDER=gcp-kms` with key A in
  `ZELKOVA_MASTER_KEY_REF`, and key B in the `NEW` variables.

The credentials need decrypt on the old key, and encrypt and decrypt on the new key.
The core unwraps each new wrap once as a check. A failure on the new key rolls the
transaction back, and each row stays as it was.

## Check 6: timeouts, retries, startup and the health check

Each KMS call of the provider follows these rules:

- Each attempt has a timeout of 10 seconds. The timeout applies to the token request
  of ADC and to the KMS request, each with the rest of the deadline.
- The call tries up to 4 times, with exponential backoff from 250 ms and jitter.
- All attempts of one call end within 30 seconds. Startup waits 30 seconds for
  PostgreSQL too.
- A network failure, a timeout, a CRC32C mismatch and HTTP 429, 500, 502, 503 and 504
  are retryable. A token request of ADC that times out is retryable too.
- HTTP 400, 401, 403 and 404 and each other failure of ADC are not retryable. A second attempt
  gives the same result.

Encrypt and decrypt change no state in KMS, so a retry is safe.

**Startup.** `loadDataKeys` unwraps each data key. If KMS is not reachable, the call
fails after its retries. The instance then exits at startup step 4, and the message
names the key and the cause. The specification, section "System store", part 4, already states
this behaviour.

**The health check.** `check()` sends one encrypt of one byte, with one attempt. It
needs only the role of wrap and unwrap. It gives `ok` or `unavailable`. The health
check must cache the result, for example for 60 seconds. A load balancer can call the
health check every few seconds, and each probe is a billed KMS call.

## Check 7: the tests

- **The tests of the core** use an in-process fake provider, as check 7 does. It
  wraps with AES-256-GCM, and `reachable = false` makes each call fail. It covers
  acceptance tests 6, 7, 10 and 14. It belongs in `@zelkovajs/adapter-kit/testing`,
  so a test of the core and a test of an application can both use it.
- **The tests of `@zelkovajs/key-gcp-kms`** use a fake KMS over HTTP, as
  `fake-kms.mjs` does. The provider takes `endpoint`, `auth` and the limits as
  options, so a test needs no network.
- **The manual check** runs `manual.mjs` against a real key. It covers the error codes
  of real KMS, the key file and `gcloud` paths of ADC, and a real new key version.

## The manual run

On 2026-12-09, one person ran `manual.mjs` against a real key. The run used:

- a Google Cloud project with a billing account;
- the location `asia-southeast1`, the key ring `zelkova-trial`, and the software keys
  `master-a` (key A) and `master-b` (key B);
- ADC from `gcloud auth application-default login --no-launch-browser`. The ADC file
  held user credentials, so `google-auth-library` made a `UserRefreshClient`;
- `GOOGLE_CLOUD_QUOTA_PROJECT` set to the project of the keys. The ADC file named a
  different project as its quota project.

The run used the sketch `key-gcp-kms.mjs` of the trial, not the package
`@zelkovajs/key-gcp-kms`. The checklist of #494 starts an instance with the package
and a real key, but it covers only ADC, wrap and unwrap. #552 ran parts `8a` to `8i`
with the package. The part "The manual run with the package" below states the result.

| Part | Result |
| --- | --- |
| `8a` ADC | `PASS`. `UserRefreshClient`, a token in 231 ms |
| `8b` wrap and unwrap | `PASS`. 113 bytes of ciphertext, version 1, `SOFTWARE`. Wrap 1148 ms, unwrap 454 ms |
| `8c` a different additional authenticated data | `PASS`. `400 INVALID_ARGUMENT`, "Decryption failed." |
| `8d` a wrong `plaintextCrc32c` | `PASS`. `400 INVALID_ARGUMENT` |
| `8e` rewrap `env` to key A, then key A to key B | `PASS`. 762 ms and 1492 ms for 3 data keys. A second run changed nothing |
| `8f` 12 unwraps one after the other | 1096 ms. The health probe gave `ok` |
| `8g` a key without permission | `PASS`. `403 PERMISSION_DENIED`, 1 attempt, the IAM role in the message |
| `8h` after a new primary version | `PASS` for the new wrap: it used version 2. The check of `usedPrimary` failed on a missing field. The trial now reads a missing field as false |
| `8i` after a person disabled version 1 | `FAIL` at once: the unwrap succeeded. `PASS` 2 minutes later: `400 FAILED_PRECONDITION`, 1 attempt |

These are the lines of the runs, in the order of the runs. In these lines, `<project>`
is the project of the keys, and `<quota project>` is the project of the ADC file. The
other text is exact.

The first main run gave a project that does not exist to part `8g`:

```text
PASS 8a: ADC gives an access token {"client":"UserRefreshClient","projectId":"<quota project>","credentialsFile":"well-known file or metadata server","tokenMs":232}
PASS 8b: wrap and unwrap of a data key of 32 bytes {"ciphertextBytes":113,"version":"projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/1","protectionLevel":"SOFTWARE","usedPrimary":true,"wrapMs":1190,"unwrapMs":470}
INFO 8b: the state file for 8h and 8i "/tmp/zelkova-trial-0006.json"
PASS 8c: KMS refuses the wrapped key with a different additional authenticated data {"status":400,"code":"INVALID_ARGUMENT","message":"Decryption failed."}
PASS 8d: KMS refuses a wrong plaintextCrc32c {"status":400,"code":"INVALID_ARGUMENT"}
PASS 8e: rewrap env -> gcp-kms of 3 data keys {"ms":1025}
PASS 8e: rewrap from key A to key B; a second run changes nothing {"ms":1674}
INFO 8f: 12 unwraps one after the other, as loadDataKeys does them {"ms":1153}
INFO 8f: the health probe "ok"
FAIL 8g: a key without permission fails at once, with the IAM role in the message {"status":404,"attempts":1,"message":"Google Cloud KMS encrypt on projects/zelkova-denied-check-000/locations/asia-southeast1/keyRings/x/cryptoKeys/y failed: HTTP 404 NOT_FOUND: Project 'projects/zelkova-denied-check-000' not found."}
RESULT: 1 check(s) failed
```

The second main run gave `projects/bigquery-public-data/...` to part `8g`. That
project exists, and the credentials cannot use it:

```text
PASS 8a: ADC gives an access token {"client":"UserRefreshClient","projectId":"<quota project>","credentialsFile":"well-known file or metadata server","tokenMs":231}
PASS 8b: wrap and unwrap of a data key of 32 bytes {"ciphertextBytes":113,"version":"projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/1","protectionLevel":"SOFTWARE","usedPrimary":true,"wrapMs":1148,"unwrapMs":454}
INFO 8b: the state file for 8h and 8i "/tmp/zelkova-trial-0006.json"
PASS 8c: KMS refuses the wrapped key with a different additional authenticated data {"status":400,"code":"INVALID_ARGUMENT","message":"Decryption failed."}
PASS 8d: KMS refuses a wrong plaintextCrc32c {"status":400,"code":"INVALID_ARGUMENT"}
PASS 8e: rewrap env -> gcp-kms of 3 data keys {"ms":762}
PASS 8e: rewrap from key A to key B; a second run changes nothing {"ms":1492}
INFO 8f: 12 unwraps one after the other, as loadDataKeys does them {"ms":1096}
INFO 8f: the health probe "ok"
PASS 8g: a key without permission fails at once, with the IAM role in the message {"status":403,"attempts":1,"message":"Google Cloud KMS encrypt on projects/bigquery-public-data/locations/asia-southeast1/keyRings/x/cryptoKeys/y failed: HTTP 403 PERMISSION_DENIED: Permission 'cloudkms.cryptoKeyVersions.useToEncrypt' denied on resource 'projects/bigquery-public-data/locations/asia-southeast1/keyRings/x/cryptoKeys/y' (or it may not exist). Give the service account the role roles/cloudkms.cryptoKeyEncrypterDecrypter on the key."}
RESULT: all checks passed
```

`after-rotation` ran at once after `gcloud kms keys versions create --primary`:

```text
FAIL 8h: the old wrap still unwraps after a new primary version; usedPrimary is false {}
PASS 8h: a new wrap uses the new primary version; keyRef stays the same {"before":"projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/1","after":"projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/2"}
RESULT: 1 check(s) failed
```

`after-disable` ran at once after `gcloud kms keys versions disable 1`, and again 2
minutes later:

```text
FAIL 8i: the wrap of a disabled version fails at once, with no retry {}
RESULT: 1 check(s) failed
```

```text
PASS 8i: the wrap of a disabled version fails at once, with no retry {"status":400,"attempts":1,"message":"Google Cloud KMS decrypt on projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a failed: HTTP 400 FAILED_PRECONDITION: projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/1 is not enabled, current state is: DISABLED."}
RESULT: all checks passed
```

### The answers of the run

**Each check of the sketch passes on real KMS.** Wrap and unwrap, the additional
authenticated data, the CRC32C fields, both rewraps and the health probe gave the
same results as the fake. 12 unwraps took about 1.1 seconds. So a startup with one
year of data keys waits about 1 second for KMS.

**Real KMS leaves out `usedPrimary` when it is false.** The JSON form of the KMS API
leaves out a boolean field that is false. The detail `{}` of the first `8h` line shows
that the field was not in the answer. The trial check expected `usedPrimary === false`,
so it failed. `manual.mjs` now reads a missing field as false. The package does not read
`usedPrimary`. Only its fake, `packages/key-gcp-kms/test/support/fake-kms.ts`, sends
the field, and the fake always sends a value.

**KMS applies a change of a key version some minutes later.** After the new primary
version, the next wrap used version 2 at once. A probe unwrapped the `8b` wrap about
1 minute later. Its answer had `usedPrimary: true`. A second probe, about 1 more minute
later, got no `usedPrimary` field. After the disable, the unwrap of version 1 still
succeeded at once. 2 minutes later, it failed with `FAILED_PRECONDITION`. The README of
the trial now tells the person to wait 3 minutes before `after-rotation` and
`after-disable`.

The package and the core do not need a change for this:

- The package does not read `usedPrimary`, and it never asks KMS for the primary
  version.
- The data key rotation of #487 (`openDataKeyring` in
  `packages/core/src/store/data-keys.ts`) rotates the data keys of Zelkova, not the
  KMS key versions. It matches only `master_key_provider` and `master_key_ref`.
- `rewrapDataKeys` unwraps each new wrap once as a check. If KMS refuses that unwrap,
  the transaction rolls back, and no row changes. The run did not check an unwrap
  of a version that is less than 1 minute old.

An operator must know one effect. After a disable, an unwrap of the old version can
still succeed for some minutes. So an instance can start, and fail at a later restart.
A test of "disable the old version, then restart" gives a false pass during that time.

**A key in a project that does not exist gives `404 NOT_FOUND`, not `403`.** Both
failed at once, with 1 attempt. The package gives the code `not_found` for `404` and
`permission_denied` for `403`. It adds the IAM role to the message only for `403`.
The README of the trial now names `bigquery-public-data` for part `8g`.

**The `gcloud` path of ADC works.** `google-auth-library` read the file of `gcloud auth
application-default login`. The `projectId` of `8a` is the quota project of that file,
not the project of the key. The library reads `GOOGLE_CLOUD_QUOTA_PROJECT`, and the
run used it to bill the project of the keys. No run covered a key file of a service
account.

## The manual run with the package

On 2026-12-09, one person ran `manual.mjs` with `TRIAL_PROVIDER=package` against a real
key (#552). The script loaded the package `@zelkovajs/key-gcp-kms` 0.8.0 from
`packages/key-gcp-kms/dist/index.js`. The loader of the trial resolved it from
`examples/monthly-sales-report`, as the core resolves it from the project root.

The run used the same project, location, key ring, keys, ADC and
`GOOGLE_CLOUD_QUOTA_PROJECT` as the run with the sketch. Part `8g` used a key in
`bigquery-public-data`. Before the run, `master-a` had version 1 (disabled) and
version 2 (primary).

1. The main run wrapped the test key with version 2.
2. `gcloud kms keys versions create --primary` made version 3. After a wait of 3
   minutes, `after-rotation` ran.
3. `gcloud kms keys versions disable 2` disabled version 2. After a wait of 3 minutes,
   `after-disable` ran.

The package does not tell the key version of a wrap or `usedPrimary`. So in this mode,
parts `8b` and `8h` get the two facts with direct KMS calls. A failure of the package
is a `ZelkovaError`, and the script reads `status` and `attempts` from its `details`.

| Part | Result |
| --- | --- |
| `8a` ADC | `PASS`. `UserRefreshClient`, a token in 241 ms |
| `8b` wrap and unwrap | `PASS`. 113 bytes of ciphertext, version 2, `SOFTWARE`. Wrap 1213 ms, unwrap 491 ms |
| `8c` a different additional authenticated data | `PASS`. `400 INVALID_ARGUMENT`, "Decryption failed." |
| `8d` a wrong `plaintextCrc32c` | `PASS`. `400 INVALID_ARGUMENT` |
| `8e` rewrap `env` to key A, then key A to key B | `PASS`. 1094 ms and 1612 ms for 3 data keys. A second run changed nothing |
| `8f` 12 unwraps one after the other | 1156 ms. The health probe gave `ok` |
| `8g` a key without permission | `PASS`. `403`, the code `permission_denied`, 1 attempt, the IAM role in the message |
| `8h` after a new primary version | `PASS`. The old wrap unwrapped, and KMS sent no `usedPrimary`. A new wrap had `usedPrimary: true`, and the primary version was 3 |
| `8i` after a person disabled version 2 | `PASS`. `400 FAILED_PRECONDITION`, the code `non_retryable`, 1 attempt |

These are the lines of the three runs, in their order. `<project>` and
`<quota project>` have the same meaning as above. The other text is exact.

```text
INFO [package] the provider package {"file":"packages/key-gcp-kms/dist/index.js","version":"0.8.0"}
PASS [package] 8a: ADC gives an access token {"client":"UserRefreshClient","projectId":"<quota project>","credentialsFile":"well-known file or metadata server","tokenMs":241}
PASS [package] 8b: wrap and unwrap of a data key of 32 bytes {"ciphertextBytes":113,"version":"projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/2","protectionLevel":"SOFTWARE","usedPrimary":true,"wrapMs":1213,"unwrapMs":491}
INFO [package] 8b: the state file for 8h and 8i "/tmp/zelkova-trial-0006.json"
PASS [package] 8c: KMS refuses the wrapped key with a different additional authenticated data {"status":400,"code":"INVALID_ARGUMENT","message":"Decryption failed."}
PASS [package] 8d: KMS refuses a wrong plaintextCrc32c {"status":400,"code":"INVALID_ARGUMENT"}
PASS [package] 8e: rewrap env -> gcp-kms of 3 data keys {"ms":1094}
PASS [package] 8e: rewrap from key A to key B; a second run changes nothing {"ms":1612}
INFO [package] 8f: 12 unwraps one after the other, as loadDataKeys does them {"ms":1156}
INFO [package] 8f: the health probe "ok"
PASS [package] 8g: a key without permission fails at once, with the IAM role in the message {"status":403,"attempts":1,"code":"permission_denied","message":"Google Cloud KMS encrypt on projects/bigquery-public-data/locations/asia-southeast1/keyRings/x/cryptoKeys/y failed: HTTP 403 PERMISSION_DENIED: Permission 'cloudkms.cryptoKeyVersions.useToEncrypt' denied on resource 'projects/bigquery-public-data/locations/asia-southeast1/keyRings/x/cryptoKeys/y' (or it may not exist). Give the service account the role roles/cloudkms.cryptoKeyEncrypterDecrypter on the key."}
RESULT [package]: all checks passed
INFO [package] the provider package {"file":"packages/key-gcp-kms/dist/index.js","version":"0.8.0"}
PASS [package] 8h: the old wrap still unwraps after a new primary version; usedPrimary is false {"usedPrimary":"not in the answer"}
PASS [package] 8h: a new wrap uses the new primary version; keyRef stays the same {"before":"projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/2","after":"projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/3","usedPrimary":true}
RESULT [package]: all checks passed
INFO [package] the provider package {"file":"packages/key-gcp-kms/dist/index.js","version":"0.8.0"}
PASS [package] 8i: the wrap of a disabled version fails at once, with no retry {"status":400,"attempts":1,"code":"non_retryable","message":"Google Cloud KMS decrypt on projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a failed: HTTP 400 FAILED_PRECONDITION: projects/<project>/locations/asia-southeast1/keyRings/zelkova-trial/cryptoKeys/master-a/cryptoKeyVersions/2 is not enabled, current state is: DISABLED."}
RESULT [package]: all checks passed
```

### The answers of the run with the package

**Each part passes with the package.** The package gave the same KMS answers as the
sketch. The times were close to the times of the sketch: for example, 1094 ms against
762 ms for the rewrap from `env` to key A. The release gate of the specification,
section "Shipped adapters", part "Google Cloud KMS", is now met.

**The package gives the right codes.** A key without permission gave the code
`permission_denied` and the IAM role in the message. A disabled version gave the code
`non_retryable`. Both failed after 1 attempt, with no retry.

**The wait of 3 minutes is enough.** No part failed, so no part ran a second time. The
delay of a key version change in the run with the sketch did not show.

## Gaps in the specification

#479 adds these to the specification.

1. **System store, part 2.** `MasterKeyProvider` moves to the kit as `KeyProvider`,
   with the optional `check()`. The kit adds `KeyProviderModule`.
2. **System store, part 6.** `ZELKOVA_MASTER_KEY_PROVIDER` takes `env` or `gcp-kms`.
   For `gcp-kms`, `ZELKOVA_MASTER_KEY_REF` holds the CryptoKey resource name with no
   key version. The core finds the package from the project root.
3. **System store, part 4.** The startup steps state the import of the provider
   package before step 4. The readers of the bootstrap variables become `async`.
4. **System store, part 4.** An old KMS key version must stay enabled while a data key
   uses it. Name the effect of a disabled or a destroyed version.
5. **System store, part 4.** The specification says that an instance needs the key service only
   when a data key rotates. But the other instances load the new data key "when a
   write first needs it", and that unwrap calls KMS. The specification must state what a read or
   a write does then while KMS is not reachable. #487 builds the rotation.
6. **System store, parts 4 and 5.** The health check: the probe, its cache, and the
   value of `ok` while KMS is not reachable. `health()` in `store.ts` gives `ok: false`
   when `masterKey` is not `ok`. A load balancer then removes each instance, but
   acceptance test 14 says that runs continue. #487 builds the health check.
7. **System store, part 4.** The store never deletes a data key, so startup step 4 unwraps
   one more data key every 30 days. `loadDataKeys` unwraps them one after the other.
   Part `8f` of the manual run measures the time.
8. **Shipped adapters.** A part for `@zelkovajs/key-gcp-kms`: the client, ADC, the IAM
   role, the timeouts and retries, the additional authenticated data, CRC32C and the
   proxy.
9. **Application, configuration, and command line.** Three help texts say "The key
   ID, ARN or path" for `ZELKOVA_MASTER_KEY_REF` or `ZELKOVA_NEW_MASTER_KEY_REF`:
   `packages/cli/src/keys.ts`, `packages/cli/src/config.ts` and
   `packages/cli/src/commands.ts`. The last two also say "This version does not read
   it." For `gcp-kms`, the variable holds the CryptoKey resource name, and Zelkova
   reads it.

**Gaps that the manual run shows.** The manual run confirms the rules of the specification for the
key reference, the IAM role, the additional authenticated data, CRC32C and the
retryable failures. It shows these gaps:

10. **Shipped adapters, part "Google Cloud KMS".** The warning about key versions does
    not state that KMS applies a disabled version some minutes later. An instance can
    then start after the disable, and fail at a later restart. #551 owns this gap.
    The change of #551 adds the delay to the specification and to
    `docs/site/guides/master-key.md`.
11. **Shipped adapters, part "Google Cloud KMS".** The specification asks for the manual run of
    this record before the package ships. The run used the sketch of the trial, not
    the package. #552 ran the parts of the manual run with the package on 2026-12-09,
    and each part passed. So the gate is met. The change of #552 adds this to the
    sentence of the specification.
12. **Shipped adapters, part "Google Cloud KMS".** The specification states that the manual run is
    still to do. The run is complete. This change corrects that sentence.

## Consequences

- #486 adds `KeyProvider`, `KeyProviderModule` and the fake provider to the kit. It
  adds `@zelkovajs/key-gcp-kms` with `google-auth-library` 11.3.4. It can copy the
  provider, the loader and the fake KMS of the trial.
- The core does not depend on `google-auth-library` or on `@google-cloud/kms`.
- A deployment on Cloud Run or GKE needs no key file: the metadata server gives the
  token. A deployment elsewhere needs a key file or workload identity federation.
- #487 decides the cache of the health probe and the value of `ok`.
