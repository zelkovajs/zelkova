# The first run

This page starts an instance of the project from [Create a project](./create-a-project.md).
Then it runs the workflow `summarize-notes` from the console. Run each command in the
directory of the project.

## 1. Prepare the two databases

The instance keeps its own state in one database. The `notes` data context reads the
notes from a second database. Both databases can be on the same server.

1. Create the database of the instance and the database of the notes:

   ```sh
   createdb zelkova_dev
   createdb app
   ```

2. Create the database user of the `app-db` adapter. Choose a password:

   ```sh
   psql -d app -c "create role app_reader login password 'choose-a-password'"
   ```

3. Create the notes table with its two sample rows:

   ```sh
   psql -d app -f sql/notes.sql
   ```

4. Give the user read access to the table:

   ```sh
   psql -d app -c "grant select on notes to app_reader"
   ```

`zelkova.config.ts` holds the address of the notes database:

<<< ../../../packages/create-zelkova/template/zelkova.config.ts

If your server is not on `localhost:5432`, set `ZELKOVA__APP__DB__HOST` and
`ZELKOVA__APP__DB__PORT` before you start the instance.

## 2. Start the instance

Set `ZELKOVA_DATABASE_URL` to the database of the instance. `zelkova dev` uses the
`env` secret store, so the two credentials also go in environment variables. Then
start the instance:

```sh
export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@localhost:5432/zelkova_dev
export ZELKOVA_SECRET__APP_DB=choose-a-password
export ZELKOVA_SECRET__ANTHROPIC='<Anthropic API key>'
npm run dev
```

The `dev` script runs `zelkova dev`. At the first start, the command does these
steps:

1. It creates a development master key in `.zelkova/dev.key`. The key encrypts the
   data of the instance. Do not use this key in production.
2. It applies the migrations to the database of the instance.
3. It invites the owner `owner@example.com`, and it prints an invitation URL.

Do not open that URL yet. Step 3 replaces it.

The adapter `app-db` and the model have no secret reference yet. So the instance
starts without them. It prints one line that ends with "The adapter is unavailable."
and one line that ends with "The model is unavailable." Step 5 sets the two secrets.

## 3. Give the owner the role `analyst`

The owner holds the administrative permissions only. The workflow needs the
permissions of the role `analyst`. `zelkova accounts create-owner --role` gives the
owner that role.

::: warning
`zelkova accounts create-owner` works only while no active owner exists. So do this
step before you set the password of the owner.
:::

Keep `zelkova dev` running. Run these commands in a second terminal:

```sh
export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@localhost:5432/zelkova_dev
export ZELKOVA_MASTER_KEY=$(cat .zelkova/dev.key)
npx zelkova accounts create-owner --email owner@example.com --name Owner --role analyst
```

The command prints `The owner holds the roles: analyst.` It also prints a new
invitation URL. The URL of step 2 no longer works.

## 4. Sign in as the owner

1. Open the invitation URL of step 3 in a browser.
2. Set the password of the owner. An owner needs a second factor, so the console
   opens the page `/enroll`.
3. Type the password again, and click **Use an authenticator app**.
4. Scan the QR code with your authenticator app, and keep the backup codes.
5. Type the code from the app, and click **Confirm**.

The console shows its home page. The commands of step 5 need the code of the app. A
passkey also works in the console, but `curl` cannot use a passkey.

## 5. Set the two secrets

The instance needs two secrets. Each one names its environment variable from step 2:

| Secret | Kind | Reference |
| --- | --- | --- |
| `connection.app-db` | `connection` | `ZELKOVA_SECRET__APP_DB`, the password of `app_reader` from step 1 |
| `model.anthropic` | `model` | `ZELKOVA_SECRET__ANTHROPIC`, your Anthropic API key |

You can set each secret on the [Secrets](../concepts/console.md#secrets) page of the
console. This guide uses the API with the session cookie of the owner. Run these
commands in the second terminal:

```sh
curl -s -c cookies.txt -H 'Origin: http://localhost:8080' \
  -H 'Content-Type: application/json' \
  -d '{"email":"owner@example.com","password":"<owner password>"}' \
  http://localhost:8080/auth/sign-in/email

curl -s -b cookies.txt -c cookies.txt -H 'Origin: http://localhost:8080' \
  -H 'Content-Type: application/json' \
  -d '{"code":"<code from the app>"}' \
  http://localhost:8080/auth/two-factor/verify-totp

curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
  -H 'Content-Type: application/json' \
  -d '{"kind":"connection","ref":"ZELKOVA_SECRET__APP_DB"}' \
  http://localhost:8080/v1/admin/secrets/connection.app-db

curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
  -H 'Content-Type: application/json' \
  -d '{"kind":"model","ref":"ZELKOVA_SECRET__ANTHROPIC"}' \
  http://localhost:8080/v1/admin/secrets/model.anthropic
```

Each `PUT` answers with the status 204. Add `-w '%{http_code}\n'` to see the status.
This command lists the names and the references of the secrets, without their values:

```sh
curl -s -b cookies.txt http://localhost:8080/v1/admin/secrets
```

Delete `cookies.txt` when you finish. It holds a session cookie of the owner.

## 6. Restart the instance

The instance opens the adapter only at startup. So restart it:

1. Stop `zelkova dev` with Ctrl+C.
2. Start it again with `npm run dev`.

This time, the command prints no invitation. It also prints no line that says "The
adapter is unavailable." or "The model is unavailable."

## 7. Run the workflow

1. Open `http://localhost:8080/workflows`.
2. Open `summarize-notes`.
3. Enter `10` as the limit.
4. Start the run.

The console opens the page of the run. The status starts as `queued` or `running`.
Then it changes to `succeeded`, without a reload of the page. The result holds the
number of notes and the summary of the model.

If the run fails, the run page shows the error code, the step and the message.

## Clean up

1. Stop `zelkova dev` with Ctrl+C.
2. If you do not need the two databases, delete them: `dropdb zelkova_dev` and
   `dropdb app`.

## Next steps

- [Add an approval](./approval.md) adds a second person, who approves each run.
- [Workflows and runs](../concepts/workflows-and-runs.md) explains steps, retries
  and the statuses of a run.
- [Secrets and connections](../concepts/secrets-and-connections.md) explains the
  secret store and the secrets.
