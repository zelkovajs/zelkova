# Milestone 1: the first run, by hand

This checklist runs the milestone 1 scenario against a real instance and a real model.
The source of the scenario is `WHITEPAPER.md`, section Milestones, part "1. First run".
The automated form of the same scenario is
`examples/monthly-sales-report/test/scenario.test.ts`.

A person does each step. Record the result as a comment on issue #24.

Milestone 2 changed the example. The run now waits for an approval before it ends, so
step 8 of this checklist no longer ends with `succeeded`. To run the example as it is
now, use `docs/milestones/2-approval.md`.

## What you need

- Node.js 24 and pnpm 11.
- A PostgreSQL 16 server or later that you can reach from this computer.
- An Anthropic API key that can use the model in `app.model` of
  `examples/monthly-sales-report/zelkova.config.ts`.
- `psql` and `curl`.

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

## 2. Prepare the two databases

The instance keeps its own state in one database. The `crm` data context reads the
sales from a second database. Both can be on the same server.

1. Create the database of the instance and the database of the sales:

       createdb zelkova_dev
       createdb crm

2. Create the database user that the `crm-db` adapter uses. Give it read access only:

       psql -d crm -c "create role crm_reader login password 'choose-a-password'"

3. Create the sales table with its sample rows:

       psql -d crm -f examples/monthly-sales-report/sql/sales.sql

4. Give the user read access to the table:

       psql -d crm -c "grant select on sales to crm_reader"

If the server is not on `localhost:5432`, set `ZELKOVA__APP__CRM__HOST` and
`ZELKOVA__APP__CRM__PORT` in step 3.

## 3. Start the instance

Run these commands in `examples/monthly-sales-report`:

    export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@localhost:5432/zelkova_dev
    pnpm exec zelkova dev

Check each item:

- [ ] The command prints `Created the development master key in .zelkova/dev.key.`
- [ ] The command prints the number of migrations that it applied.
- [ ] The command prints `The database has no active owner. Open this URL to set the
      owner's password:` and a URL.
- [ ] `curl http://localhost:8080/readyz` answers with the status 200.

The `crm-db` adapter and the model have no stored secret yet. So the instance starts
without them, and it prints one line for each: "The adapter is unavailable" and "The
model is unavailable". Step 6 stores the secrets.

## 4. Give the owner the sales-analyst role

The owner holds the administrative permissions only. The workflow needs
`reports:run`, `crm:read` and `model:default`, and the role `sales-analyst` grants
them. `zelkova accounts create-owner --role` gives the owner that role.

Keep `zelkova dev` running. Run these commands in a second terminal, in
`examples/monthly-sales-report`:

    export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@localhost:5432/zelkova_dev
    export ZELKOVA_MASTER_KEY=$(cat .zelkova/dev.key)
    pnpm exec zelkova accounts create-owner --email owner@example.com --name Owner \
      --role sales-analyst

The example has no build output. So the command compiles `src` as `zelkova dev` does,
and it reads the roles file from the compiled files. It does not start the application.

- [ ] The command prints `The owner holds the roles: sales-analyst.`
- [ ] The command prints a new invitation URL. The URL of step 3 no longer works.

## 5. Sign in as the first owner

1. Open the invitation URL of step 4 in a browser.
2. Set the password of the owner. The email is `owner@example.com`.
3. Sign in at `http://localhost:8080/sign-in`.

- [ ] The console shows the home page after the sign-in.

## 6. Store the two secrets

Milestone 1 has no console page for secrets. Use the API with a session cookie. Run
these commands in a second terminal:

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

- [ ] Each `PUT` answers with the status 204. Add `-w '%{http_code}\n'` to see it.
- [ ] `curl -s -b cookies.txt http://localhost:8080/v1/admin/secrets` lists both
      names, without their values.

## 7. Restart the instance

The instance opens the adapter and the model at startup. Milestone 1 does not open them
again when a secret changes.

1. Stop `zelkova dev` with Ctrl+C.
2. Start it again with `pnpm exec zelkova dev`.

- [ ] The command does not print an owner invitation this time.
- [ ] The command prints no line that says "The adapter is unavailable" or "The model is
      unavailable".

## 8. Run the workflow from the console

1. Open `http://localhost:8080/workflows`.
2. Open `monthly-sales-report`.
3. Enter `2026-11` as the month and `kr` as the region.
4. Start the run.

- [ ] The console opens the run page.
- [ ] The run page shows the status `queued` or `running` first.
- [ ] The status changes to `succeeded` without a reload of the page.
- [ ] The result holds `month`, `region` and `draft`.
- [ ] The draft is a summary of the sales of November in Korea. It names Acme, Hanbit
      and Sejong. It does not name Globex or Initech.

## 9. Record the result

Write a comment on issue #24 with these items:

- the date, the commit and the model ID;
- the result of each check above;
- the text of the draft;
- each problem that you found.

## Clean up

1. Stop `zelkova dev` with Ctrl+C.
2. Delete `cookies.txt`. It holds a session cookie of the owner.
3. Delete the two databases if you do not need them: `dropdb zelkova_dev` and
   `dropdb crm`.
