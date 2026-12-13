# The master key

The instance encrypts its internal keys and its other encrypted data with data keys. The
master key encrypts each data key. This guide explains the master key settings and the change to a new master key.

[Data security](../concepts/data-security.md) states which data the keys protect, and
what a stolen copy of the database shows.

## How the keys work

- A data key is an AES-256 key. The store encrypts each internal key and each other
  encrypted value with a data key.
- The master key wraps each data key. The database holds only the wrapped data keys.
- At startup, the instance unwraps each data key with the master key, and it keeps
  the data keys in memory.

If the master key does not match the data keys, the instance does not start:

```text
The data key dk_... uses the master key env sha256:..., but this instance has env sha256:.... Use the same master key.
```

If you lose the master key, nobody can unwrap the data keys. The encrypted data and
the internal keys are then lost. Each session then ends, and each TOTP secret becomes unreadable. Keep a copy of the master key in a safe place outside the database.
[A lost master key](./backup-and-restore.md#a-lost-master-key) states how
`zelkova keys reset` starts Zelkova again with a new master key.

## The `env` provider

The master key provider gives the master key to the instance. This version has two
providers: `env` and `gcp-kms`. The `env` provider reads the master key from the
environment:

| Variable | Value |
| --- | --- |
| `ZELKOVA_MASTER_KEY_PROVIDER` | `env`. This is the default. |
| `ZELKOVA_MASTER_KEY` | the master key: 32 bytes in Base64 |

Make a master key with one of these commands:

```sh
openssl rand -base64 32
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

The provider identifies a master key by a fingerprint, for example
`env sha256:3f2a9c4b1d0e8f76`. The fingerprint is the start of the SHA-256 hash of the
key. The messages and the admin log show the fingerprint, never the key.

`zelkova dev` makes its own master key in `.zelkova/dev.key`. Use that key for
development only.

## The rules for production

The `env` provider keeps the master key beside the database. So it does not start
when `NODE_ENV` is `production`. The instance, `zelkova check`, `zelkova migrate` and
`zelkova keys rewrap` all stop with this message:

```text
ZELKOVA_MASTER_KEY_PROVIDER is "env", and NODE_ENV is "production". The env provider keeps the master key beside the database. Use a key service in production.
```

A production deployment needs a key service. This version supports Google Cloud KMS,
with the provider `gcp-kms`. Other key services will come when somebody asks for them.

## The `gcp-kms` provider

The `gcp-kms` provider keeps the master key in a Cloud KMS key. The key never leaves
KMS. KMS wraps and unwraps each data key.

| Variable | Value |
| --- | --- |
| `ZELKOVA_MASTER_KEY_PROVIDER` | `gcp-kms` |
| `ZELKOVA_MASTER_KEY_REF` | the resource name of the CryptoKey, without a key version |

The provider is in the package `@zelkovajs/key-gcp-kms`. Install it in the project:

```sh
npm install @zelkovajs/key-gcp-kms
```

Without the package, the instance does not start:

```text
ZELKOVA_MASTER_KEY_PROVIDER is "gcp-kms", but the project has no package @zelkovajs/key-gcp-kms. Install it: pnpm add @zelkovajs/key-gcp-kms
```

[Deploy an instance](./deploy.md#set-up-google-cloud-kms) shows how to create the key
and give access to it.

The key reference has the form
`projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>`. Do not add
`/cryptoKeyVersions/...`. KMS encrypts with the primary version of the key. So a new
key version in KMS does not change the key reference, and the instance still starts.

::: warning
Keep each old key version enabled while a data key uses it. A data key stays on its
key version until `zelkova keys rewrap` moves it. If you disable that version, no
instance can start. If you destroy that version, you lose the data keys on it and
the data that they encrypt.

Before you disable a version, move its data keys to a different KMS key with
[`zelkova keys rewrap`](#change-the-master-key). A rewrap cannot move them to a new
version of the same key.

KMS applies a disabled version some minutes after the change. Until then, an instance
can still start. So a restart soon after the disable does not prove that the instance
can start without that version. After the disable, wait some minutes. Then restart one
instance to check the change.
:::

Each KMS call has a limit of 10 seconds for each attempt, and up to 4 attempts. All
the attempts of one call end within 30 seconds. If KMS is not reachable at startup,
the instance stops after these attempts.

## Check the master key settings

`zelkova check` checks the master key settings, and it needs no database. If a
bootstrap variable is set, the provider must be known, and the key must be set and
valid:

```sh
ZELKOVA_DATABASE_URL=postgres://zelkova@db/zelkova ZELKOVA_MASTER_KEY=abc npx zelkova check
```

```text
Startup stopped at step 1: ZELKOVA_MASTER_KEY must be 32 bytes in Base64.
```

The check does not open the database. So it cannot find a key that does not match
the data keys.

## Data key rotation

Each instance makes a new data key when the active data key is older than
`store.dataKeyRotation`. The default is `30d`. The new key encrypts each new value.
The old key stays in the database, so the instance still decrypts the old values.

- An encryption makes the instance read the ID of the active data key, at most once a
  minute. A new ID makes the instance unwrap the new key and write with it.
- The instance does this check in the background. So the encryption that starts a
  rotation still uses the old key. The next encryptions use the new key.
- One instance makes the new data key. A second instance that tries at the same time
  makes no key. It loads the key of the first instance.
- A value that a data key not in memory encrypted makes the instance unwrap that key.
- The store never deletes a data key. So each start unwraps one more data key for each
  rotation period.

The rotation writes one `keys.rotate` entry to the admin log, in the same transaction
as the new key. The entry holds no key material:

| Field | Value |
| --- | --- |
| `kind` | `admin` |
| `account_id` | `acc_00000000000000000000000000`. No account starts the rotation. |
| `meta.action` | `keys.rotate` |
| `meta.oldDataKey` and `meta.newDataKey` | the IDs of the old and the new data key |
| `meta.masterKeyProvider` and `meta.masterKeyRef` | the provider and the key reference of the master key |

### When the key service stops

A running instance keeps its data keys in memory. So when the key service stops, the
runs and the secret reads continue. These things change:

- A due rotation waits. The instance encrypts with the data key that it has, and it
  tries the rotation again after a minute. It writes a `warn` line for each failed try.
- If the instance reads a value of a data key that is not in memory, the read fails
  with `source_unavailable`. The step then tries again.
- The health check of the store reports `masterKey` as `unavailable`. It checks the
  key service at most once in 60 seconds, because each check is a billed call.

`/readyz` still answers `200` while the key service is down. So the load balancer
keeps each instance. The `env` provider has no key service, so its `masterKey` is
always `ok`.

## Change the master key

`zelkova keys rewrap` unwraps each data key with the old master key. Then it wraps
the data key with the new master key. No encrypted row changes. So the time of the
command does not depend on the size of the data.

The command does all the changes in one transaction. If a step fails, each data key
stays as it was.

### Move from `env` to `gcp-kms`

Give the old key in the `env` variables, and the new key in the `NEW_` variables:

```sh
export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@<host>:5432/<database>
export ZELKOVA_MASTER_KEY=<the old master key>
export ZELKOVA_NEW_MASTER_KEY_PROVIDER=gcp-kms
export ZELKOVA_NEW_MASTER_KEY_REF=projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>
npx zelkova keys rewrap
```

Then set `ZELKOVA_MASTER_KEY_PROVIDER=gcp-kms` and `ZELKOVA_MASTER_KEY_REF` on each
instance, and restart each instance.

To move from one KMS key to a different one, set `ZELKOVA_MASTER_KEY_PROVIDER=gcp-kms`.
Put the old key in `ZELKOVA_MASTER_KEY_REF`. The credentials need the role
`roles/cloudkms.cryptoKeyEncrypterDecrypter` on both keys.

### The steps for a new `env` key

1. Make the new master key:

   ```sh
   openssl rand -base64 32
   ```

2. Set the database URL, the old key and the new key:

   ```sh
   export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@<host>:5432/<database>
   export ZELKOVA_MASTER_KEY=<the old master key>
   export ZELKOVA_NEW_MASTER_KEY=<the new master key>
   ```

3. Run the command:

   ```sh
   npx zelkova keys rewrap
   ```

4. Put the new key in `ZELKOVA_MASTER_KEY` of each instance.
5. Restart each instance.

The new key uses the same variables as the old key, with `NEW_` after `ZELKOVA_`:
`ZELKOVA_NEW_MASTER_KEY_PROVIDER`, `ZELKOVA_NEW_MASTER_KEY` and
`ZELKOVA_NEW_MASTER_KEY_REF`. The default provider of the new key is also `env`.

The command prints each data key that it changed:

```text
Rewrapped 1 data key(s) with the master key env sha256:3f2a9c4b1d0e8f76:
  dk_01JD8Q5X0Z6V3N8K2M4P7R9T1W
Put the new key in the ZELKOVA_MASTER_KEY variables of each instance, and restart each instance.
```

### The running instances

A running instance keeps the data keys in memory. It needs the master key again when
it starts, and when it rotates or loads a data key. So the instances can run while the
command runs.

After the command, an instance with the old key does not rotate the data key. If an
instance with the new key makes a new data key, an instance with the old key cannot
unwrap it. So restart each instance soon after step 4.

::: warning
After the command, an instance with the old key cannot start. Before the command, an
instance with the new key cannot start. So do not start or restart an instance
between step 3 and step 4.
:::

### When the command stops

| Cause | Result |
| --- | --- |
| `ZELKOVA_NEW_MASTER_KEY` is not set | The command stops with the exit code 2 before it connects. |
| The new key is the same as the old key | The command stops, and it changes nothing. |
| The old key did not wrap a data key | The command stops with the exit code 1. It names the data key, and it changes nothing. |
| A migration of the store or the logger is pending | The command stops. Run `npx zelkova migrate` first. |
| The new key wraps each data key already | The command prints `No data key changed.` and exits with the code 0. |

So you can run the command again after a success. The second run changes nothing.

## The admin log entry

Each run that changes a data key writes one `keys.rewrap` entry to the admin log. The
entry commits in the same transaction as the new wraps. So if the transaction rolls
back, no entry remains. A run that changes no data key writes no entry.

The entry holds no key material. It holds these values:

| Field | Value |
| --- | --- |
| `kind` | `admin` |
| `account_id` | `acc_00000000000000000000000000`. No account runs the command, so the entry uses the actor of `zelkova migrate`. |
| `meta.action` | `keys.rewrap` |
| `meta.dataKeys` | the count of data keys that the run changed |
| `meta.alreadyRewrapped` | the count of data keys that the new key wrapped before the run |
| `meta.oldMasterKeyProvider` and `meta.oldMasterKeyRef` | the provider and the fingerprint of the old key |
| `meta.newMasterKeyProvider` and `meta.newMasterKeyRef` | the provider and the fingerprint of the new key |

An account with the permission `zelkova:logs` can read the entries. An owner and an
administrator have it. Use one of these ways:

- In the console, open **Logs**. Set **Kind** to `admin`, and click **Apply**. Click
  **Show** on an entry to see its `meta`.
- Send `GET /v1/admin/logs?kind=admin` with the session cookie of the console. The
  response holds `items`, newest first, and `next` for the next page.

```sh
curl -s --cookie "<the session cookie>" "https://zelkova.example.com/v1/admin/logs?kind=admin"
```

The [console](../concepts/console.md#logs) page lists each filter of the Logs page.

You can also read the entries in the database of the instance:

```sh
psql "$ZELKOVA_DATABASE_URL" -c "select at, account_id, meta from logs where meta->>'action' = 'keys.rewrap' order by at"
```

[`zelkova keys rewrap`](../reference/cli.md#zelkova-keys-rewrap) in the reference
lists the variables of the command.
