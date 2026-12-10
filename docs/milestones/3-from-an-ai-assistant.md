# Milestone 3: from an AI assistant, by hand

This checklist runs the milestone 3 scenario against a real instance, a real
PostgreSQL server, a real model and Claude Code. The source of the scenario is
`WHITEPAPER.md`, section Milestones, part "3. From an AI assistant". The automated
form of the same scenario is `examples/monthly-sales-report/test/mcp-scenario.test.ts`.

A person does each step. Record the result as a comment on issue #345.

The scenario has three people. Each person uses a separate browser session:

| Person | Email | Role | Does |
| --- | --- | --- | --- |
| The owner | `owner@example.com` | the system role `owner` | invites Alice and Bob, and assigns their roles |
| Alice | `alice@example.com` | `sales-analyst` | asks Claude for the report, and approves the invoice reminder |
| Bob | `bob@example.com` | `report-approver` | approves the report in the inbox |

Use a different browser profile or a private window for each person. A browser keeps
one session cookie for each site, so two people in one window sign out each other.

## What you need

- Node.js 24 and pnpm 11.
- Docker. The checklist starts a local PostgreSQL 17 server in a container. Do not use
  a cloud database.
- An Anthropic API key that can use the model in `app.model` of
  `examples/monthly-sales-report/zelkova.config.ts`.
- Claude Code, on the computer that runs the instance. Claude Code must reach
  `http://localhost:8080/mcp`.
- `curl` and `jq`.

The claude.ai website, Claude Desktop and the mobile apps connect from the Anthropic
cloud. They cannot reach `localhost`, so this checklist uses Claude Code.

If the instance runs on a remote computer, the browser of the sign-in must reach
`http://localhost:8080` too. Open an SSH tunnel from the computer with the browser:
`ssh -N -L 8080:127.0.0.1:8080 <user>@<remote computer>`.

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

## 2. Start PostgreSQL in Docker

The instance keeps its own state in one database. The `crm` data context reads and
writes a second database. Both are on one local server.

1. Start the server. It listens only on `127.0.0.1`:

       docker run -d --name zelkova-m3-pg -e POSTGRES_PASSWORD=postgres \
         -p 127.0.0.1:5432:5432 postgres:17

2. Create the database of the instance and the database of the CRM:

       docker exec zelkova-m3-pg psql -U postgres -c "create database zelkova_dev"
       docker exec zelkova-m3-pg psql -U postgres -c "create database crm"

3. Create the database user of the `crm-db` adapter:

       docker exec zelkova-m3-pg psql -U postgres -d crm \
         -c "create role crm_reader login password 'choose-a-password'"

4. Create the tables with their sample rows. Run this command at the root of the
   repository:

       docker exec -i zelkova-m3-pg psql -U postgres -d crm \
         < examples/monthly-sales-report/sql/sales.sql

5. Give the user access to the tables. The user reads `sales` and `customers`, and it
   adds rows to `invoice_reminders`:

       docker exec zelkova-m3-pg psql -U postgres -d crm -c "grant select on sales, customers to crm_reader"
       docker exec zelkova-m3-pg psql -U postgres -d crm \
         -c "grant select, insert, update on invoice_reminders to crm_reader"
       docker exec zelkova-m3-pg psql -U postgres -d crm \
         -c "grant usage on sequence invoice_reminders_id_seq to crm_reader"

If port 5432 is not free, use a different port, for example `-p 127.0.0.1:5433:5432`.
Then set `ZELKOVA__APP__CRM__PORT=5433` in step 3, and use that port in
`ZELKOVA_DATABASE_URL`.

- [ ] `docker exec zelkova-m3-pg psql -U postgres -d crm -c "select count(*) from customers"`
      prints `5`.
- [ ] The same command for `invoice_reminders` prints `0`.

## 3. Start the instance

This checklist uses `AppModule`, which saves the reports with the file system adapter.
Run these commands in `examples/monthly-sales-report`:

    mkdir -p .zelkova/reports
    export ZELKOVA_DATABASE_URL=postgres://postgres:postgres@localhost:5432/zelkova_dev
    pnpm run dev

- [ ] The command prints `The database has no active owner. Open this URL to set the
      owner's password:` and a URL.
- [ ] The command prints `"msg":"Zelkova started."` with `"workflows":2`.
- [ ] `curl http://localhost:8080/readyz` answers with the status 200.

The adapter `crm-db` and the model have no stored secret yet. So the instance prints
one line for each of them that says that it is unavailable. Step 5 stores the secrets.

## 4. Sign in as the owner

1. Open the invitation URL of step 3 in the browser session of the owner.
2. Set the password of the owner. The email is `owner@example.com`.
3. Sign in at `http://localhost:8080/sign-in`.

- [ ] The console shows the home page, and the header shows **People**.

## 5. Store the two secrets, and check the model

Run these commands in a second terminal, in `examples/monthly-sales-report`:

    curl -s -c cookies.txt -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"email":"owner@example.com","password":"<owner password>"}' \
      http://localhost:8080/auth/sign-in/email

    curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"kind":"connection","value":"choose-a-password"}' \
      -w '%{http_code}\n' http://localhost:8080/v1/admin/secrets/connection.crm-db

    curl -s -b cookies.txt -X PUT -H 'Origin: http://localhost:8080' \
      -H 'Content-Type: application/json' \
      -d '{"kind":"model","value":"<Anthropic API key>"}' \
      -w '%{http_code}\n' http://localhost:8080/v1/admin/secrets/model.anthropic

- [ ] Each `PUT` prints `204`.

Then restart the instance, because it opens the adapters at startup. Stop
`pnpm run dev` with Ctrl+C, and start it again.

- [ ] The command prints no line that says that an adapter or the model is unavailable.
- [ ] `curl -s -b cookies.txt http://localhost:8080/v1/admin/models | jq '.items[] | {name, allowed, available}'`
      shows `default` with `allowed: true` and `available: true`. `zelkova dev` allows
      each new model.

## 6. Invite Alice and Bob, and assign their roles

Do the steps of section 8 of `docs/milestones/2-approval.md` as the owner. Alice gets
`sales-analyst`, and Bob gets `report-approver`. Each person accepts the invitation
in the own browser session.

- [ ] The People page of the owner shows Alice and Bob with the status `active`.
- [ ] As Alice, **My account** lists `crm:remind` and `model:default` in the
      permissions.

## 7. Connect Claude Code as Alice

1. Run `claude --version`. Write down the version.
2. Add the server for your user:

       claude mcp add --transport http --scope user zelkova http://localhost:8080/mcp

3. Start Claude Code, and run `/mcp`. Select `zelkova`, and authenticate.
4. Claude Code opens the browser. If it cannot open a browser, it prints the URL. Open
   the URL in the browser session of Alice.
5. Sign in as Alice. The console opens the page **Connect a client**.
6. Read the values on the page. Keep each box ticked, and click **Allow**.

- [ ] The page names the client and the metadata URL
      `https://claude.ai/oauth/claude-code-client-metadata`.
- [ ] Access to shows `http://localhost:8080/mcp`.
- [ ] The permissions hold `reports:run` and `crm:remind`, and no `zelkova:` permission.
- [ ] `/mcp` in Claude Code shows `zelkova` as connected, with the tools
      `monthly-sales-report` and `read-report`.
- [ ] **My account** of Alice lists the client, with the time of the consent.

## 8. Ask for the November report for Korea

Ask Claude in Claude Code: "Make the monthly sales report for Korea for November 2026."

- [ ] Claude calls the tool `monthly-sales-report` with `{ "month": "2026-11", "region": "kr" }`.
      Claude Code asks you to allow the tool call. Allow it.
- [ ] The tool call returns a task. Claude Code shows the task, and it polls it.
- [ ] The task goes to `input_required`. Claude Code tries to open the link
      `http://localhost:8080/runs/<run ID>`. On a remote computer it prints the link.

Write down the run ID from the link.

As Alice, open the link in the browser. Do not approve yet.

- [ ] The run page shows the status `waiting`, and the question names
      `send_invoice_reminder` with the invoice `INV-2026-0912` of Acme.
- [ ] The steps show `load-sales`, `draft-report/turn-1`, a tool call of
      `lookup_customer` and `draft-report/turn-2` as `completed`.

## 9. Record what Claude Code does after the link

Claude Code answers the URL elicitation with `tasks/update`. That update must not
approve the reminder. Look at the terminal of Claude Code and at the console. Then
check each item:

- [ ] Write down what Claude Code showed: the link, a prompt or a message.
- [ ] Write down what the model of Claude said about the wait.
- [ ] The run page still shows the status `waiting`, with the same question.
- [ ] `docker exec zelkova-m3-pg psql -U postgres -d crm -c "select count(*) from invoice_reminders"`
      still prints `0`.

## 10. Alice approves the reminder in the console

Do these steps as Alice, on the run page of step 8:

1. Read the question. It shows the input of the tool call.
2. Approve the call.

- [ ] The run continues without a reload of the page. The steps show the tool call of
      `send_invoice_reminder` as `completed`.
- [ ] `invoice_reminders` holds one row for the customer `1` and the invoice
      `INV-2026-0912`. Its `requested_by` is the account ID of Alice.
- [ ] The run waits again, with the question `Publish the kr report for 2026-11?` and
      the draft. The draft names the reminder.
- [ ] The task in Claude Code stays open.

## 11. Restart the instance while the run waits for Bob

1. Stop `pnpm run dev` with Ctrl+C.
2. Start it again with `pnpm run dev`.
3. Reload the run page of Alice.

- [ ] The run still has the status `waiting`, with the same question.
- [ ] The Inbox of Bob shows the run after the restart.
- [ ] Claude Code still polls the task. If the restart broke the poll, write down what
      Claude Code showed.

## 12. Bob approves the report

Do these steps as Bob:

1. Open **Inbox**.
2. Click **Answer** on the run of `monthly-sales-report`.
3. Select the box `approve`, and click **Send the answer**.

- [ ] The run page of Alice shows the status `succeeded`.
- [ ] The result is `{ "status": "published", "path": "monthly/kr/2026-11.md" }`.
- [ ] The steps show three model turns, `draft-report/turn-1` to `draft-report/turn-3`,
      each one time. The restart did not ask the model again for a saved turn.
- [ ] The **Logs** page shows three `model.call` entries for the run.
- [ ] `invoice_reminders` still holds one row.

## 13. Read the report in Claude

- [ ] The task in Claude Code completes without a new request from you.
- [ ] Claude shows the result, with the path `monthly/kr/2026-11.md`.
- [ ] `.zelkova/reports/monthly/kr/2026-11.md` holds the draft of step 10.

Then ask Claude: "Read the report for Korea for November 2026."

- [ ] Claude calls `read-report`, and shows the text of the report.

## 14. Check DBOS by hand

SPECS.md, section "Testing module", requires a person to check the behaviour on DBOS
before a milestone ships. The automated tests run the run rules on an engine in
memory, not on DBOS. Use the run ID of step 8.

1. The saved steps. Run this command:

       docker exec zelkova-m3-pg psql -U postgres -d zelkova_dev -c \
         "select function_id, function_name from dbos.operation_outputs where workflow_uuid = '<run ID>' order by function_id"

   - [ ] Each step and each model turn has one row. No name occurs two times.

2. The encryption. DBOS stores only ciphertext of the data of a run. Run this command:

       docker exec zelkova-m3-pg psql -U postgres -d zelkova_dev -c \
         "select count(*) from dbos.operation_outputs where workflow_uuid = '<run ID>' and (output like '%Acme%' or output like '%INV-2026-0912%')"

   - [ ] The command prints `0`.
   - [ ] The same check on `dbos.workflow_status` for the column `inputs` prints `0`.

3. The recovery after a crash. Ask Claude for the report for Korea again. When the
   run waits for the reminder, stop the instance with `kill -9` on its process. Do not
   use Ctrl+C. Then start the instance again with `pnpm run dev`.

   - [ ] The run still waits at the reminder approval.
   - [ ] Approve the reminder, and approve the report as Bob. The run succeeds.
   - [ ] The steps of the run show each model turn one time.

4. The retries and the instance limit. This checklist does not cause a failure of a
   source. Write down each check of these two items that you did, and its result.

## 15. Revoke the access of Claude

Do these steps as Alice:

1. Open **My account**.
2. Click **Revoke** in the row of Claude Code.
3. Click **Revoke the access**.

Then ask Claude for any tool of `zelkova`.

- [ ] The request of Claude Code gets the status `401`. Claude Code shows that the
      server needs a new authentication.
- [ ] **My account** shows the client as revoked.

## 16. Record the result

Write a comment on issue #345 with these items:

- the date, the commit and the model ID;
- the product and the version of Claude: Claude Code and the output of
  `claude --version`;
- the result of each check above;
- what Claude Code did after the link of step 9;
- each problem that you found.

## Clean up

1. Stop `pnpm run dev` with Ctrl+C.
2. Remove the server from Claude Code: `claude mcp remove --scope user zelkova`.
3. Delete `cookies.txt`. It holds a session cookie of the owner.
4. Stop and delete the PostgreSQL container: `docker rm -f zelkova-m3-pg`.
5. If you do not need the report, delete `.zelkova/reports/monthly`.
