# Milestone 5: safe with real data, by hand

This checklist runs the milestone 5 scenario against a real instance and a real
PostgreSQL server. It also uses a real Google Cloud KMS key, a hosted model and a
self-hosted model.
The source of the scenario is `WHITEPAPER.md` (tag `v0.11.0`), section Milestones, part "5. Safe with
real data". The automated form of the same scenario is
`examples/monthly-sales-report/test/safe-scenario.test.ts`. That test uses a fake KMS,
a fake model runtime and a software passkey.

A person does each step. Record the result as a comment on issue #494.
The run of 2026-12-09 used a shorter form of this checklist, and
[its comment on issue #494](https://github.com/zelkovajs/zelkova/issues/494#issuecomment-7544661594)
states the changes and the result.

The scenario has four people. Each person uses a separate browser session:

| Person | Email | Role | Does |
| --- | --- | --- | --- |
| The owner | `owner@example.com` | the system role `owner` | enrolls TOTP, invites the others and sets the budgets |
| Dana | `dana@example.com` | the system role `admin` | enrolls a passkey |
| Alice | `alice@example.com` | `sales-analyst` | starts the report until her budget runs out |
| Bob | `bob@example.com` | `report-approver`, then also `sales-analyst` | approves the report of Alice, then starts a report |

Use a different browser profile or a private window for each person. A browser keeps
one session cookie for each site, so two people in one window sign out each other.

## What you need

- Node.js 24 and pnpm 11.
- Docker. The checklist starts a local PostgreSQL 17 server in a container. Do not use
  a cloud database.
- Ollama on the computer of the instance. The model `llama3.1` needs about 5 GB of
  disk.
- An Anthropic API key that can use the model in `app.model` of
  `examples/monthly-sales-report/zelkova.config.ts`.
- A Google Cloud project that you own. The project needs a billing account. Do not use a project of your
  company. A KMS key costs a small amount each month.
- The Google Cloud CLI, `gcloud`.
- An authenticator app for TOTP, for example on a phone.
- A passkey for Dana, for example the password manager of the browser or a phone.
- `curl`, `jq` and `xxd`.

A browser refuses a passkey on an IP address. So open the console at
`http://localhost:8080`, not at `http://127.0.0.1:8080`.

If the instance runs on a remote computer, open an SSH tunnel from the computer with
the browser: `ssh -N -L 8080:127.0.0.1:8080 <user>@<remote computer>`.

## 1. Build the workspace

Run these commands at the root of the repository:

    pnpm install
    pnpm build

- [ ] `examples/monthly-sales-report/dist/main.js` exists. `zelkova start` runs that
      file.

## 2. Create the KMS key

Run these commands. Replace `<project>` with the ID of your project:

    gcloud services enable cloudkms.googleapis.com --project <project>
    gcloud kms keyrings create zelkova-m5 --location europe-west3 --project <project>
    gcloud kms keys create master --keyring zelkova-m5 --location europe-west3 \
      --purpose encryption --project <project>
    gcloud kms keys add-iam-policy-binding master --keyring zelkova-m5 \
      --location europe-west3 --member user:<your Google account> \
      --role roles/cloudkms.cryptoKeyEncrypterDecrypter --project <project>
    gcloud auth application-default login
    gcloud auth application-default set-quota-project <project>

The instance gets its access token from these Application Default Credentials.

- [ ] `gcloud kms keys list --keyring zelkova-m5 --location europe-west3 --project <project>`
      lists `master` with the purpose `ENCRYPT_DECRYPT`.

## 3. Start the self-hosted model

Start Ollama with a context of 32,768 tokens. `contextTokens` of the model `private` in
`examples/monthly-sales-report/src/app.module.ts` has the same value:

    OLLAMA_CONTEXT_LENGTH=32768 ollama serve

Get the model in a second terminal:

    ollama pull llama3.1

- [ ] `curl -s http://localhost:11434/v1/models | jq '.data[].id'` lists `"llama3.1"`.

## 4. Start PostgreSQL in Docker

Do step 2 of `docs/milestones/3-from-an-ai-assistant.md`. Use the container name
`zelkova-m5-pg` in place of `zelkova-m3-pg`.

- [ ] `docker exec zelkova-m5-pg psql -U postgres -d crm -c "select count(*) from customers"`
      prints `5`.

## 5. Migrate, create the owner and start the instance

Run these commands in `examples/monthly-sales-report`. Do not set `ZELKOVA_MASTER_KEY`.
`zelkova dev` always uses a development key, so this checklist uses `zelkova start`:

    mkdir -p .zelkova/reports
    export ZELKOVA_DATABASE_URL=postgres://postgres:postgres@localhost:5432/zelkova_dev
    export ZELKOVA_MASTER_KEY_PROVIDER=gcp-kms
    export ZELKOVA_MASTER_KEY_REF=projects/<project>/locations/europe-west3/keyRings/zelkova-m5/cryptoKeys/master
    pnpm run migrate
    pnpm exec zelkova accounts create-owner --email owner@example.com --name Owner
    pnpm run start

- [ ] `create-owner` prints an invitation URL. Write it down.
- [ ] The instance prints `"msg":"Zelkova started."` with `"workflows":2`.
- [ ] This command prints one row with `gcp-kms` and the key reference:

      docker exec zelkova-m5-pg psql -U postgres -d zelkova_dev \
        -c "select master_key_provider, master_key_ref from data_keys"

The adapter `crm-db` and the model `default` have no stored secret yet. So the
instance prints one line for each of them that says that it is unavailable.

## 6. The owner enrolls TOTP

1. Open the invitation URL of step 5 in the browser session of the owner.
2. Set the password of the owner.
3. On the page `/enroll`, type the password, and click **Use an authenticator app**.
4. Scan the QR code with the authenticator app. Write down one backup code.
5. Type the code of the app, and click **Confirm**.

- [ ] Before step 5, `http://localhost:8080/` in the same window opens the sign-in
      page or `/enroll`, not the console.
- [ ] After step 5, the console shows the home page.

## 7. Store the two secrets, and allow the models

Run these commands in a second terminal, in `examples/monthly-sales-report`. The second
command needs a fresh code of the authenticator app:

    curl -s -c cookies.txt -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"email":"owner@example.com","password":"<owner password>"}' \
      http://localhost:8080/auth/sign-in/email

    curl -s -b cookies.txt -c cookies.txt -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' -d '{"code":"<code of the app>"}' \
      -o /dev/null -w '%{http_code}\n' http://localhost:8080/auth/two-factor/verify-totp

    curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"kind":"connection","value":"choose-a-password"}' \
      -w '%{http_code}\n' http://localhost:8080/v1/admin/secrets/connection.crm-db

    curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"kind":"model","value":"<Anthropic API key>"}' \
      -w '%{http_code}\n' http://localhost:8080/v1/admin/secrets/model.anthropic

- [ ] The first command prints `{"twoFactorRedirect":true,"twoFactorMethods":["totp"]}`.
      The password alone gives no session.
- [ ] The second command prints `200`. Each `PUT` prints `204`.

Restart the instance, because it opens the adapters at startup. Stop `pnpm run start`
with Ctrl+C, and start it again with the variables of step 5.

- [ ] The instance prints no line that says that an adapter or a model is unavailable.

Then open **Models** in the console of the owner. `zelkova start` does not allow a new
model by itself.

1. Allow `default`.
2. Allow `private`.

- [ ] **Models** shows `private` with the kind `openai`, and both models as available.
- [ ] **Data contexts** shows `crm` with the restriction `private`.

## 8. Invite the people, and enroll a passkey for Dana

Do these steps as the owner, on the page **People**:

1. Invite Alice with the system role `member`. In the row of Alice, assign
   `sales-analyst`.
2. Invite Bob with the system role `member`. In the row of Bob, assign
   `report-approver`.
3. Invite Dana with the system role `admin`.

Alice and Bob each open their invitation URL and set a password. Then do these steps
as Dana:

1. Open the invitation URL of Dana, and set a password.
2. On the page `/enroll`, click **Add a passkey**. Create the passkey in the browser.
3. Sign out. Then sign in with the email and the password of Dana.
4. Sign in with the passkey.

- [ ] After step 1, the page opens `/enroll`, not the console.
- [ ] After step 2, the console shows the home page.
- [ ] After step 3, the page asks for the passkey, and it gives no session.
- [ ] After step 4, the console shows the home page of Dana.
- [ ] Alice and Bob sign in with a password only, with no second factor.
- [ ] **Logs**, filter `admin`, shows a `factor.add` entry for the owner and for Dana.

## 9. A run that reads the CRM data and then asks the hosted model fails

Do this step as Alice. Open **Workflows**, and start `monthly-sales-report` with
these values:

| Field | Value |
| --- | --- |
| `month` | `2026-11` |
| `region` | `kr` |
| `model` | `default` |

- [ ] The run fails with the code `model_not_allowed` in the step `draft-report/turn-1`.
- [ ] The message of the error names the context `crm` and the model `private`.
- [ ] The run page shows the restricted models `private`.
- [ ] As the owner, **Models** shows no call of `default` in the usage of the month.

## 10. Alice's budget runs out, and Zelkova refuses her next model call

This command prints the account ID of Alice. Use the `cookies.txt` of step 7:

    curl -s -b cookies.txt http://localhost:8080/v1/admin/accounts \
      | jq -r '.items[] | select(.email == "alice@example.com") | .id'

Do these steps as the owner, on the page **Models**:

1. Set a budget with the scope `account`, the target `*` and the limit `20`.
2. Set a budget with the scope `account`, the account ID of Alice and the limit `0.01`.

Then Alice starts `monthly-sales-report` with the month `2026-11` and the region `kr`.
Keep the model `private`. Wait for the draft of Ollama. The run then waits for the
report approver. Bob approves it in his **Inbox**.

Alice starts the report again with the same input. Repeat until a run fails. One run of
a local model costs about 0.001 to 0.002 USD at the internal price, so the limit needs
some runs. Each run can take some minutes.

The model can ask for an invoice reminder. The run then waits for the approval of Alice
first. Approve the reminder as Alice on the run page.

- [ ] The first run succeeds, and `.zelkova/reports/monthly/kr/2026-11.md` holds its draft.
- [ ] A later run fails with the code `budget_exceeded` in a step `draft-report/turn-<n>`.
- [ ] The message of the error says that the `account` budget of `0.01` USD is spent.
- [ ] **Models**, usage by account, shows a cost for Alice of `0.01` USD or more.
- [ ] Write down the number of runs before the refusal.

## 11. Bob's runs go on

Do these steps as the owner. Open **People**, and give Bob the role `sales-analyst`
too. Then do these steps as Bob:

1. Start `monthly-sales-report` with the month `2026-11` and the region `us`.
2. Wait for the draft. Nobody else approves reports, so the run waits.
3. Cancel the run.

- [ ] The run waits with the question `Publish the us report for 2026-11?`.
- [ ] Bob cannot approve his own report.
- [ ] After step 3, the run has the status `cancelled`.

## 12. A copy of the database shows no data key and no run data

Make a copy of the database, as a thief would:

    docker exec zelkova-m5-pg pg_dump -U postgres zelkova_dev > m5-dump.sql

Then look for the data of the runs in the copy. `pg_dump` writes a `bytea` value in
hexadecimal, so each check looks for the text and for its hexadecimal form:

    for text in 'Hanbit' 'billing@acme.example' 'Publish the kr report' '<the first line of the draft>' '<Anthropic API key>'; do
      echo "$text: $(grep -c -F "$text" m5-dump.sql) $(grep -c -F "$(printf '%s' "$text" | xxd -p | tr -d '\n')" m5-dump.sql)"
    done

Do the same check on the DBOS tables of the run of step 10. DBOS stores the steps of
each run:

    docker exec zelkova-m5-pg psql -U postgres -d zelkova_dev -c \
      "select count(*) from dbos.operation_outputs where output like '%Hanbit%'"

- [ ] Each line of the loop ends with `0 0`.
- [ ] The DBOS command prints `0`. The same check on `dbos.workflow_status` for the
      column `inputs` prints `0`.
- [ ] `grep -c -F 'alice@example.com' m5-dump.sql` prints a number above `0`. The copy
      holds the plain columns, so the checks above read the right file.
- [ ] The `data_keys` rows of the copy name `gcp-kms`. The copy holds no master key.

The data keys are in the copy only in the form that KMS wrapped. Without access to the
KMS key, nobody can unwrap them. The automated test checks each data key byte by byte,
because the fake KMS shows the plain data key.

## 13. Check the leave-out lists

Read the part "Leave out" of each milestone 5 issue. Compare each list with the list of
`WHITEPAPER.md` (tag `v0.11.0`) for milestone 5.

- [ ] Each item of each list is in the whitepaper list, or it names a later milestone
      that the whitepaper names.
- [ ] No step of this checklist uses AWS KMS, Vault, the S3 adapter, the secret store
      adapter or 1Password.

## 14. Record the result

Write a comment on issue #494 with these items:

- the date, the commit, the model ID of `default` and the Ollama model;
- the result of each check above;
- each problem that you found.

## Clean up

1. Stop `pnpm run start` and `ollama serve` with Ctrl+C.
2. Delete `cookies.txt` and `m5-dump.sql`. The first holds a session cookie of the
   owner.
3. Stop and delete the PostgreSQL container: `docker rm -f zelkova-m5-pg`.
4. Remove your role on the key. Then destroy its key version, because a key version
   costs money each month:

       gcloud kms keys remove-iam-policy-binding master --keyring zelkova-m5 \
         --location europe-west3 --member user:<your Google account> \
         --role roles/cloudkms.cryptoKeyEncrypterDecrypter --project <project>
       gcloud kms keys versions destroy 1 --key master --keyring zelkova-m5 \
         --location europe-west3 --project <project>

5. If you do not need the report, delete `.zelkova/reports/monthly`.
6. If you do not need the model, run `ollama rm llama3.1`.
