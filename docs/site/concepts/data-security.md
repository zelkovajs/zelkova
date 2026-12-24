# Data security

Zelkova keeps its state in one PostgreSQL database. The instance encrypts the
sensitive values in that database, and it keeps the other values plain. This page
states which data the encryption protects, how the keys work, and where the data is
plain.

## What the instance encrypts

The instance encrypts each value in a column with a name that ends in `_enc`. These
columns hold the content that a person or a program gives to Zelkova:

| Table | Encrypted columns | What they hold |
| --- | --- | --- |
| `internal_keys` | `key_enc` | The two keys that Zelkova makes for itself: the auth secret of the sessions and the key of the idempotency hashes |
| `secrets` | `value_enc` | The value of each secret of the `database` secret store |
| `runs` | `input_enc`, `result_enc`, `error_message_enc` | The input, the result and the error message of each run |
| `run_waits` | `question_enc`, `default_answer_enc`, `answer_enc` | The question, the default answer and the answer of each wait |
| `logs` | `data_enc` | The data of each log entry |
| `schedules` | `input_enc` | The input that a schedule gives to each run |
| `chat_sessions` | `input_enc`, `messages_enc` | The proposed input and the messages of a chat conversation |
| `chat_outbox` | `item_enc` | Each message that waits for delivery to a chat app |

The workflow engine also saves the result and the error message of each step. The
instance encrypts each of them before the engine saves it. So the tables of the
engine hold only ciphertext for these values.

A credential that an administrator sets, such as a database password or a model API
key, is a secret. With the default `database` secret store, the table `secrets` keeps
each value, and a data key encrypts it. With a secret store outside Zelkova, such as
1Password, the database holds no secret value. Then the instance keeps each value only
in memory. [Secrets and connections](./secrets-and-connections.md) explains the secret
store.

## What stays plain

The other columns stay plain. The instance must read them in a query, so it cannot
encrypt them. It uses them to find, sort and filter rows, to check access, to start
queued runs and to delete expired rows. Some examples:

| Table | Plain columns |
| --- | --- |
| `runs` | `workflow`, `status`, `trigger`, `caller_account_id`, `error_code`, `error_step`, `created_at`, `started_at`, `finished_at` |
| `run_waits` | `name`, `status`, `tool` |
| `logs` | `kind`, `name`, `run_id`, `account_id`, `outcome`, `error_code`, `duration_ms`, `usage`, `meta`, `at` |
| `accounts` | `display_name`, `email`, `system_role`, `status` |
| `secret_refs` | `name`, `ref`, `updated_by`, `updated_at` |
| `schedules` | `name`, `workflow`, `cron`, `run_as` |
| `model_calls` | `model`, `account_id`, `workflow`, `input_tokens`, `output_tokens`, `cost_usd` |

So the plain columns show who did what and when. They show little of the content of
the work.

::: warning
Do not put sensitive data in a name or in the reason of a cancel. The instance does
not encrypt the name of a workflow, a secret, a schedule or a section. It keeps the reason of a
cancel plain in `runs.cancel_reason`.
:::

## The chain of keys

The instance uses two levels of keys:

```text
master key  (outside the database)
    │  wraps
    ▼
data key    (in the table data_keys, wrapped)
    │  encrypts
    ▼
the _enc columns of many rows in many tables
```

- A data key is an AES-256 key. One data key encrypts many rows in many tables.
- The master key wraps each data key. The `data_keys` table holds only the wrapped
  data keys.
- Each encrypted value names the data key that encrypted it.
- The instance binds each encrypted value to its table, its column and its row. If
  somebody copies the value to a different row, it does not decrypt.

To wrap a data key is to encrypt it with the master key. To unwrap a data key is to
decrypt it with the master key. At startup, the instance unwraps each data key. Then
it keeps the data keys in memory. It needs the master key again only for a new data
key. Each instance makes a new data key after `store.dataKeyRotation`, `30d` by
default. [The master key](../guides/master-key.md#data-key-rotation) states the
rotation.

## Why two levels of keys

The master key could encrypt each row directly. Two levels are better for these
reasons:

- Speed: the instance encrypts and decrypts each row in its own memory. It calls the
  master key provider only at startup, not for each row.
- Cost: a key service charges for each call. The instance makes a small number of
  calls at startup.
- Size limits: a key service encrypts only small values. A data key is 32 bytes, so
  it fits. A run result can be much larger.
- Outages: if the key service stops, a running instance continues. A start of an
  instance needs the key service. A data key rotation waits until the service returns.

Two levels also make a change of the master key fast. `zelkova keys rewrap` wraps
each data key again, and no encrypted row changes.

## What a key service adds

The master key provider `env` reads the master key from an environment variable. The
master key is then in the memory and in the environment of each instance.

A key service keeps the master key itself. This version supports Google Cloud KMS, with
the provider `gcp-kms`. Other key services will come when somebody asks for them. A
key service adds these protections:

- The master key never leaves the service. The instance sends a wrapped data key, and
  the service sends back the data key.
- The service checks the permission of the instance before each unwrap.
- The service keeps an audit record of each call.
- An operator can remove the permission of the instance. After that, a new start of
  the instance cannot unwrap the data keys.

A running instance keeps its data keys in memory. So a removal of the permission
stops the instance only at its next start.

## Where the data is plain

The encryption protects the data in the database and in its backups. In these places,
the data is plain:

- In the memory of an instance. The instance decrypts each value that it uses, and it
  keeps the data keys in memory.
- In an API response. The instance decrypts the input and the result of a run for a
  caller who may see the run. [Workflows and runs](./workflows-and-runs.md#who-sees-a-run)
  states who that is.
- In a call to a model. The LLM provider sends the prompt to the model provider, and
  the prompt can hold data from a run.
- In a call to a data source. A tool sends and gets plain data through its adapter.
- In a message to a chat app. The instance decrypts each message in `chat_outbox`, and
  the adapter sends it to the chat app.

Each log line on standard output holds the log entry without its data. The instance
writes the data only to the encrypted `data_enc` column.

## A stolen copy of the database

A person with a copy of the database or of a backup sees these values:

- each plain column, for example the names and the emails of the accounts;
- the names of the workflows, and the status and the times of each run;
- the names and the references of the secrets;
- the model use and the cost of each account and each workflow;
- the wrapped data keys.

That person does not see these values:

- the value of a secret, because the database does not hold it;
- the internal keys;
- the input, the result or the error message of a run or of a step;
- the question or the answer of a wait;
- the data of a log entry;
- the messages of a chat conversation.

To read the encrypted values, the person also needs the master key. With the `env`
provider, the master key is in the environment of each instance. So a person who gets
the database and that environment can read all the data. For this reason, the
instance refuses the `env` provider when `NODE_ENV` is `production`.

`zelkova keys rewrap` does not encrypt the rows again. So an old backup and the old
master key still give the data. Keep each old master key as safe as the backup that
it opens. A data key rotation also does not encrypt the old rows again.

## Related pages

- [The master key](../guides/master-key.md) states the master key settings and the
  steps to change the master key.
- [Secrets and connections](./secrets-and-connections.md) explains the stored
  secrets.
- [Workflows and runs](./workflows-and-runs.md) explains the runs and their data.
