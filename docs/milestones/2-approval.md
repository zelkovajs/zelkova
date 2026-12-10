# Milestone 2: the approval, by hand

This checklist runs the milestone 2 scenario against a real instance, a real PostgreSQL
server, a real model and a real Google Drive. The source of the scenario is
`WHITEPAPER.md`, section Milestones, part "2. Approval". The automated form of the same
scenario is `examples/monthly-sales-report/test/scenario.test.ts`.

A person does each step. Record the result as a comment on issue #239.

The scenario has three people. Each person uses a separate browser session:

| Person | Email | Role | Does |
| --- | --- | --- | --- |
| The owner | `owner@example.com` | the system role `owner` | invites Alice and Bob, and assigns their roles |
| Alice | `alice@example.com` | `sales-analyst` | starts the report, and finds the saved file |
| Bob | `bob@example.com` | `report-approver` | approves the report in the inbox |

Use a different browser profile or a private window for each person. A browser keeps
one session cookie for each site, so two people in one window sign out each other.

## What you need

- Node.js 24 and pnpm 11.
- Docker. The checklist starts a local PostgreSQL 17 server in a container. Do not use
  a cloud database.
- An Anthropic API key that can use the model in `app.model` of
  `examples/monthly-sales-report/zelkova.config.ts`.
- A Google account. A personal account uses its My Drive. A Google Workspace account
  can use a shared drive in place of My Drive.
- A Google Cloud project, in which you can enable the Google Drive API.
- `curl` and `jq`.

Since milestone 5, the example drafts each report with the self-hosted model `private`.
So start Ollama before the instance. Step 3 of `docs/milestones/5-safe-with-real-data.md`
states the commands.

Since milestone 7, the example depends on `@zelkovajs/adapter-browser`. So
`zelkova dev` also builds and starts a local browser worker in Docker, and it needs
Docker. The first build downloads about 1 GB. Issue #633 tracks a change that starts
no worker for a module without a browser adapter.

## 1. Build the workspace

Run these commands at the root of the repository:

    pnpm install
    pnpm build

The `zelkova` command, the console files and the packages of the example come from
the build output.

## 2. Start PostgreSQL in Docker

The instance keeps its own state in one database. The `crm` data context reads the
sales from a second database. Both are on one local server.

1. Start the server. It listens only on `127.0.0.1`:

       docker run -d --name zelkova-m2-pg -e POSTGRES_PASSWORD=postgres \
         -p 127.0.0.1:5432:5432 postgres:17

2. Create the database of the instance and the database of the sales:

       docker exec zelkova-m2-pg psql -U postgres -c "create database zelkova_dev"
       docker exec zelkova-m2-pg psql -U postgres -c "create database crm"

3. Create the database user of the `crm-db` adapter. Give it read access only:

       docker exec zelkova-m2-pg psql -U postgres -d crm \
         -c "create role crm_reader login password 'choose-a-password'"

4. Create the sales table with its sample rows. Run this command at the root of the
   repository:

       docker exec -i zelkova-m2-pg psql -U postgres -d crm \
         < examples/monthly-sales-report/sql/sales.sql

5. Give the user read access to the table:

       docker exec zelkova-m2-pg psql -U postgres -d crm -c "grant select on sales to crm_reader"

If port 5432 is not free, use a different port, for example `-p 127.0.0.1:5433:5432`.
Then set `ZELKOVA__APP__CRM__PORT=5433` in step 4, and use that port in
`ZELKOVA_DATABASE_URL`.

- [ ] `docker exec zelkova-m2-pg psql -U postgres -d crm -c "select count(*) from sales"`
      prints `7`.

## 3. Get the Google Drive credential

The example has two application modules. `AppModule` in `src/app.module.ts` saves the
reports with the file system adapter. `GoogleDriveAppModule` in `src/gdrive.module.ts`
saves them with the Google Drive adapter, in the folder `zelkova/reports` of My Drive.
The script `pnpm run dev:gdrive` starts the second module.

Do the steps of "Get the OAuth credential" on the page
[File contexts](https://zelkovajs.com/concepts/file-contexts#get-the-oauth-credential).
The source of the page is `docs/site/concepts/file-contexts.md`. Make the OAuth client,
and publish the app.

Then run the login command in `examples/monthly-sales-report`:

    pnpm exec zelkova-gdrive login --client <path of client-secret.json> > gdrive-secret.json

The command prints a URL. Open the URL in a browser, sign in, and allow the access. The
command then writes the `authorized_user` JSON to `gdrive-secret.json`.

If the command runs on a remote computer, the browser cannot reach the command on
`127.0.0.1` of that computer. Use an SSH tunnel:

1. Find the port in the URL. The value `redirect_uri` holds it, for example
   `http%3A%2F%2F127.0.0.1%3A45123`. The port is `45123`.
2. On the computer with the browser, open the tunnel:
   `ssh -N -L 45123:127.0.0.1:45123 <user>@<remote computer>`.
3. Open the URL in the browser on that computer.

The command waits 5 minutes for the browser. After the login, stop the tunnel with
Ctrl+C.

- [ ] `jq -r .type gdrive-secret.json` prints `authorized_user`.

For a shared drive, do the steps of "Make the service account" on the same page. In
`src/gdrive.module.ts`, replace `myDrive: true` with `sharedDrive: '<name of the drive>'`.
Then the secret of step 6 holds the JSON key of the service account.

## 4. Start the instance

Run these commands in `examples/monthly-sales-report`:

    export ZELKOVA_DATABASE_URL=postgres://postgres:postgres@localhost:5432/zelkova_dev
    pnpm run dev:gdrive

Check each item:

- [ ] The command prints `Created the development master key in .zelkova/dev.key.`
- [ ] The command prints the number of migrations that it applied.
- [ ] The command prints `The database has no active owner. Open this URL to set the
      owner's password:` and a URL.
- [ ] The command prints `"msg":"Zelkova started."` with `"workflows":2`.
- [ ] `curl http://localhost:8080/readyz` answers with the status 200.

The adapters `crm-db` and `reports-store` and the model have no stored secret yet. So
the instance prints one line for each of them that says that it is unavailable. Step 6
stores the secrets.

## 5. Sign in as the owner

The owner needs no application role. The owner only administers the people.

1. Open the invitation URL of step 4 in the browser session of the owner.
2. Set the password of the owner. The email is `owner@example.com`.
3. Sign in at `http://localhost:8080/sign-in`.

- [ ] The console shows the home page, and the header shows **People**.

## 6. Store the three secrets

The console has no page for secrets. Use the API with a session cookie. Run these
commands in a second terminal, in `examples/monthly-sales-report`:

    curl -s -c cookies.txt -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"email":"owner@example.com","password":"<owner password>"}' \
      http://localhost:8080/auth/sign-in/email

    curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"kind":"connection","value":"choose-a-password"}' \
      http://localhost:8080/v1/admin/secrets/connection.crm-db

    curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"kind":"model","value":"<Anthropic API key>"}' \
      http://localhost:8080/v1/admin/secrets/model.anthropic

    jq -n --rawfile value gdrive-secret.json '{kind: "connection", value: $value}' \
      | curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
          -H 'Content-Type: application/json' -d @- \
          http://localhost:8080/v1/admin/secrets/connection.gdrive

- [ ] Each `PUT` answers with the status 204. Add `-w '%{http_code}\n'` to see it.
- [ ] `curl -s -b cookies.txt http://localhost:8080/v1/admin/secrets` lists the three
      names, without their values.

Delete `gdrive-secret.json` and `client-secret.json` now. The instance holds the
credential.

## 7. Restart the instance

The instance opens the adapters at startup.

1. Stop `pnpm run dev:gdrive` with Ctrl+C.
2. Start it again with `pnpm run dev:gdrive`.

- [ ] The command does not print an owner invitation this time.
- [ ] The command prints no line that says that an adapter or the model is unavailable.

## 8. Invite Alice and Bob, and assign their roles

Do these steps as the owner, on the People page:

1. Open **People** in the header.
2. Invite Alice: the email `alice@example.com`, the name `Alice`, and the system role
   `member`.
3. Copy the invitation URL of Alice, and close the dialog.
4. Invite Bob in the same way: `bob@example.com`, `Bob` and `member`.
5. Copy the invitation URL of Bob, and close the dialog.
6. In the row of Alice, select `sales-analyst`, and click **Assign**.
7. In the row of Bob, select `report-approver`, and click **Assign**.

- [ ] The People page shows Alice and Bob with the status `invited`.
- [ ] Alice holds `sales-analyst`, and Bob holds `report-approver`.

Then accept each invitation:

1. Open the URL of Alice in the browser session of Alice. Set her password.
2. Open the URL of Bob in the browser session of Bob. Set his password.

- [ ] The People page of the owner shows Alice and Bob with the status `active`.

## 9. Bob cannot start the report

Do these steps as Bob:

1. Open `http://localhost:8080/workflows`.
2. Open `http://localhost:8080/workflows/monthly-sales-report`.

- [ ] The Workflows page shows `read-report`, but not `monthly-sales-report`.
- [ ] The page of `monthly-sales-report` says `This workflow does not exist, or you
      cannot run it.` and shows no form.

## 10. Alice starts the report

Do these steps as Alice:

1. Open `http://localhost:8080/workflows`.
2. Open `monthly-sales-report`. The page shows the version 2.
3. Enter `2026-11` as the month. Select `kr` as the region.
4. Start the run.

- [ ] The console opens the run page.
- [ ] The status changes to `waiting` without a reload of the page.
- [ ] The run page shows the question `Publish the kr report for 2026-11?` and the
      draft below it. The draft names Acme, Hanbit and Sejong. It does not name Globex
      or Initech.
- [ ] The run page shows no answer form to Alice.
- [ ] The Inbox of Alice is empty.
- [ ] The steps on the run page show `load-sales` and the model turn
      `draft-report/turn-1` as `completed`.

Write down the run ID from the address of the run page.

## 11. Alice cannot approve her own run

The console shows no answer form to Alice. So send the answer through the API, as
Alice. Run these commands in the second terminal:

    curl -s -c alice.txt -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"email":"alice@example.com","password":"<Alice password>"}' \
      http://localhost:8080/auth/sign-in/email

    curl -s -b alice.txt http://localhost:8080/v1/runs/<run ID> | jq .wait

    curl -s -b alice.txt -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"waitId":"<wait ID>","value":{"approve":true}}' \
      -w '%{http_code}\n' http://localhost:8080/v1/runs/<run ID>/answer

The second command prints the open wait. Use its `id` as the wait ID.

- [ ] `wait.mayAnswer` is `false`.
- [ ] The answer gets the status 403 and the code `permission_denied`.
- [ ] The run still has the status `waiting`.

Delete `alice.txt`.

## 12. Restart the instance while the run waits

1. Stop `pnpm run dev:gdrive` with Ctrl+C.
2. Start it again with `pnpm run dev:gdrive`.
3. Reload the run page of Alice.

- [ ] The run still has the status `waiting`, with the same question.
- [ ] The Inbox of Bob shows the run after the restart.

## 13. Bob approves the report

Do these steps as Bob:

1. Open **Inbox**. Home shows the count 1 as well.
2. Click **Answer** on the run of `monthly-sales-report`.
3. Read the question and the draft.
4. Select the box `approve`, and click **Send the answer**.

- [ ] The Inbox showed the run before the answer.
- [ ] After the answer, the Inbox of Bob is empty.
- [ ] Bob does not see the result of the run.

Do these steps as Alice:

1. Open the run page of step 10.

- [ ] The status changed to `succeeded` without a reload of the page.
- [ ] The result is `{ "status": "published", "path": "monthly/kr/2026-11.md" }`.
- [ ] The steps show `save-report` as `completed`, with one attempt.
- [ ] The steps show one model turn only, `draft-report/turn-1`. The restart and the
      answer did not call the model again.

## 14. Alice finds the report on Google Drive

1. Open Google Drive as the Google account of step 3.
2. Open the folder `zelkova`, then `reports`, then `monthly`, then `kr`.

- [ ] The folder holds one file, `2026-11.md`.
- [ ] The file holds the draft of step 10.

Then read the file back with the adapter. Do these steps as Alice:

1. Open `read-report` on the Workflows page.
2. Enter `2026-11` as the month. Select `kr` as the region.
3. Start the run.

- [ ] The run succeeds. The result holds the path `monthly/kr/2026-11.md` and the
      draft as `body`.

## 15. The timeout

A report that nobody approves within three days fails. A manual run cannot wait three
days. The test "a report that nobody approves within three days fails with timeout"
in `examples/monthly-sales-report/test/scenario.test.ts` checks it with the fake clock.

- [ ] `pnpm vitest run examples/monthly-sales-report` passes at the root of the
      repository.

## 16. Record the result

Write a comment on issue #239 with these items:

- the date, the commit and the model ID;
- the kind of drive: My Drive or a shared drive;
- the result of each check above;
- each problem that you found.

## Clean up

1. Stop `pnpm run dev:gdrive` with Ctrl+C.
2. Delete `cookies.txt`. It holds a session cookie of the owner.
3. Stop and delete the PostgreSQL container: `docker rm -f zelkova-m2-pg`.
4. If you do not need the files, delete the folder `zelkova` in Google Drive.
5. If you do not need the access any more, remove the access of the app in your Google
   account.

## Run the example without Google Drive

`AppModule` saves the reports in `.zelkova/reports` of the example, with the file
system adapter. It needs no Google credential and no secret `connection.gdrive`. Use
it to check the example before you set up Google Drive:

    mkdir -p .zelkova/reports
    pnpm run dev

The file of step 14 is then `.zelkova/reports/monthly/kr/2026-11.md`. This form does
not count for the manual run of the milestone, because the milestone needs Google
Drive.
