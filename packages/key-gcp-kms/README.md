# @zelkovajs/key-gcp-kms

The Google Cloud KMS key provider of Zelkova, a framework for AI agent workflows. The
system store of Zelkova encrypts its data with data keys. This provider wraps each
data key with a key in Cloud KMS. The master key never leaves KMS.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

    npm install @zelkovajs/key-gcp-kms @zelkovajs/adapter-kit

The package needs `@zelkovajs/adapter-kit` as a peer dependency. The core imports the
package from the project root, so install it in the project of the application.

## Configuration

Set two environment variables on each instance:

| Variable | Value |
| --- | --- |
| `ZELKOVA_MASTER_KEY_PROVIDER` | `gcp-kms` |
| `ZELKOVA_MASTER_KEY_REF` | The resource name of the CryptoKey: `projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>` |

Do not add `/cryptoKeyVersions/...` to the key reference. KMS encrypts with the primary
version of the key, and the provider refuses a key version.

The provider gets an access token from Application Default Credentials. On Cloud Run,
GKE and Compute Engine, the metadata server gives the token. Elsewhere, set
`GOOGLE_APPLICATION_CREDENTIALS` to a key file, or use workload identity federation.
The credentials need the role `roles/cloudkms.cryptoKeyEncrypterDecrypter` on the key.

Behind a proxy, set `NODE_USE_ENV_PROXY=1` too. Without it, `fetch` of Node.js ignores
`HTTPS_PROXY`, and each KMS call fails.

## Behaviour

- Each attempt of a KMS call has a limit of 10 seconds. A call tries up to 4 times.
  All attempts of one call end within 30 seconds.
- A network failure, a timeout, a CRC32C mismatch and HTTP 429, 500, 502, 503 and 504
  are retryable. Each other failure stops the call at once.
- A failed call throws a `ZelkovaError` with `details.source = 'key-service'`. The
  code is `source_unavailable` for a retryable failure. Otherwise it is
  `unauthenticated`, `permission_denied`, `not_found` or `non_retryable`.

Keep each old key version enabled while a data key uses it. A disabled version stops
the startup of each instance. A destroyed version loses each data key on it.

Before you disable a version, move its data keys to a different KMS key with
`zelkova keys rewrap`. A rewrap cannot move them to a new version of the same key.

KMS applies a disabled version some minutes after the change. Until then, an instance
can still start. So a restart soon after the disable does not prove that the instance
can start without that version. After the disable, wait some minutes. Then restart one
instance to check the change.

A test or a script can make a provider with other limits and another endpoint:
`createGcpKmsKeyProvider({ keyRef, endpoint, auth, timeoutMs, attempts, deadlineMs })`.

## License

Apache-2.0
