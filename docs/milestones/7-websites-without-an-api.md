# Milestone 7: websites without an API, by hand

This checklist runs the milestone 7 scenario against a real instance, a real
PostgreSQL server, a real browser worker and a real Slack workspace. The source of the
scenario is `WHITEPAPER.md` (tag `v0.11.0`), section Milestones, part "7. Websites without an API". The
automated form of the same scenario is
`examples/monthly-sales-report/test/browser-scenario.test.ts`. That test uses a chat
platform in memory, not Slack.

The website is the fake supplier portal of the example on `http://127.0.0.1:4310`. It
is not a real website, and its account is a test account. The login asks for a
one-time code as the second factor. The user decided this on 2026-12-04.

A person does each step. Record the result as a comment on issue #420.

The scenario has three people and one service account. Each person uses a separate
browser session:

| Person | Email | Roles | Does |
| --- | --- | --- | --- |
| The owner | `owner@example.com` | the system role `owner` | makes Alice the owner of the connection, and creates the schedule |
| Alice | `alice@example.com` | `sales-analyst`, `supplier-reader` | owns the connection `supplier-portal`, and logs in to the portal |
| Bob | `bob@example.com` | `sales-analyst`, `report-approver` | approves the reports. He has no `connections:supplier-portal` |
| `nightly-reports` | a service account | `sales-analyst`, `supplier-reader` | runs the nightly report |

Use a different browser profile or a private window for each person. A browser keeps
one session cookie for each site, so two people in one window sign out each other.

## What you need

- Linux. The browser worker runs on the host network of Docker, and Docker Desktop on
  macOS and Windows does not give the same network.
- Node.js 24 and pnpm 11.
- Docker. The checklist starts a local PostgreSQL 17 server and the browser worker in
  containers. Do not use a cloud database. The first build of the worker image
  downloads about 1 GB.
- An Anthropic API key, for step 5 of the milestone 3 checklist.
- Ollama, for the self-hosted model `private`. Step 3 of
  `docs/milestones/5-safe-with-real-data.md` states the commands.
- The free Slack workspace and the Slack app of the milestone 4 checklist,
  `docs/milestones/4-every-night-and-from-slack.md`. Alice must have a Slack user.
- A display on the computer of step 7, because the CLI login opens a Chromium window.
- `curl`, `jq` and `openssl`.

Do not use a real website or an account of a real website in this checklist.

## 1. Build the workspace, and start PostgreSQL

Do steps 1 and 2 of `docs/milestones/3-from-an-ai-assistant.md`. Use the container
name `zelkova-m7-pg` in place of `zelkova-m3-pg`.

Start Ollama too. Step 3 of `docs/milestones/5-safe-with-real-data.md` states the
commands.

- [ ] `docker exec zelkova-m7-pg psql -U postgres -d crm -c "select count(*) from customers"`
      prints `5`.

## 2. Start the fake supplier portal

Run this command in a new terminal, in `examples/monthly-sales-report`:

    pnpm run portal

- [ ] The command prints `The fake supplier portal listens on http://127.0.0.1:4310.`
- [ ] The command prints the user name `alice`, the password `fake-portal-password` and
      the code `246810`.

Keep the portal running. The portal keeps its sessions in memory. Step 9 stops it to
end each session.

## 3. Start the browser worker on the host network

The default worker of `zelkova dev` runs on the Docker bridge network. That worker
cannot reach `127.0.0.1:4310` of your computer. So start a worker on the host network.

Run these commands in a new terminal, at the root of the repository:

    docker build -t zelkova-browser-worker packages/adapter-browser/worker
    export ZELKOVA_BROWSER_WORKER_SECRET=$(openssl rand -hex 32)
    echo $ZELKOVA_BROWSER_WORKER_SECRET
    docker run --rm --init --network host --shm-size 1g --name zelkova-m7-worker \
      --security-opt seccomp=packages/adapter-browser/worker/seccomp.json \
      -e ZELKOVA_BROWSER_WORKER_SECRET -e ZELKOVA_WORKER_HOST=127.0.0.1 zelkova-browser-worker

Copy the secret that `echo` prints. The terminal of the instance needs the same value.

- [ ] The worker prints no error, and it keeps running.

## 4. Start the instance with the supplier portal

Run these commands in a new terminal, in `examples/monthly-sales-report`:

    mkdir -p .zelkova/reports
    export ZELKOVA_DATABASE_URL=postgres://postgres:postgres@localhost:5432/zelkova_dev
    export ZELKOVA__BROWSER__WORKER_URL=ws://127.0.0.1:3000/
    export ZELKOVA_BROWSER_WORKER_SECRET=<the secret of step 3>
    pnpm run dev:supplier

`zelkova dev` starts no local worker when `browser.workerUrl` has a value.

- [ ] The command prints `"msg":"Zelkova started."` with `"workflows":3`. The
      application has two workflows. The browser module adds the third workflow,
      `zelkova.browser.check-session`, because the application has a browser adapter.
- [ ] `docker ps` shows no worker container other than `zelkova-m7-worker`.

Then do steps 4 to 6 of `docs/milestones/3-from-an-ai-assistant.md`, with these
changes:

- In step 5, restart the instance with `pnpm run dev:supplier`.
- In step 6, give Alice the roles `sales-analyst` and `supplier-reader`. Give Bob the
  roles `sales-analyst` and `report-approver`.

- [ ] As Alice, **My account** lists `connections:supplier-portal` in the permissions.
- [ ] As Bob, **My account** does not list `connections:supplier-portal`.

## 5. Start the Slack adapter service, and link Alice

1. Do step 2 of `docs/milestones/4-every-night-and-from-slack.md`. Use the Slack app
   of that checklist. Add a new chat service `slack` on this instance, and start the
   service with its credential.
2. Do step 4 of the same checklist for Alice only.

- [ ] **My account** of Alice lists the Slack link.

## 6. Make Alice the owner, and set the check

Do these steps as the owner:

1. Open **Connections**, and click `supplier-portal`.
2. In the form **Owner**, choose Alice.
3. In the form **Check setting**, type `0 7 * * *` and the time zone `Asia/Seoul`.

- [ ] The page shows the status **Needs login**, the owner Alice and the check setting.
- [ ] The page shows the allowed origin `http://127.0.0.1:4310`.
- [ ] **Schedules** shows the record `browser:supplier-portal` of the browser module,
      with the next due time at 07:00 in `Asia/Seoul`. The page does not let you change
      it.
- [ ] As Alice, **Connections** shows `supplier-portal`. As Bob, the page names
      `zelkova:adapters`.

## 7. Alice logs in with the command line

The CLI login opens a Chromium window on the computer of the command. Install that
Chromium once, at the root of the repository:

    pnpm --filter @zelkovajs/adapter-browser exec playwright-core install chromium

Do these steps as Alice:

1. Open the page of `supplier-portal`, and click **Log in with the command line**.
2. Copy the upload code. The dialog shows it only once.
3. Run the command at the root of the repository:

       node packages/adapter-browser/dist/cli.js login supplier-portal --url http://localhost:8080

4. Paste the code, and press Enter.
5. In the Chromium window, log in with the user name, the password and the one-time
   code of step 2.
6. Press Enter in the terminal.

- [ ] The terminal does not show the code.
- [ ] The command prints `The status of supplier-portal is active.`, and the window
      closes.
- [ ] The page of the connection shows the status **Active**.
- [ ] Run the command again, and paste the same code. The command prints an error
      and opens no window. The code works only once.
- [ ] **Logs** shows the admin entry `browser.session-saved` with `via: 'cli'` and the
      account of Alice. No entry holds the code or a cookie.

## 8. The nightly report downloads the supplier file

Do these steps as the owner:

1. Open **People**, and choose **Service accounts** in the filter **Show**.
2. Create the service account `nightly-reports` with the display name
   `Nightly reports` and the roles `sales-analyst` and `supplier-reader`.
3. Open **Schedules**, and create a schedule with these values:

   | Field | Value |
   | --- | --- |
   | Name | `nightly-kr-report` |
   | Workflow | `monthly-sales-report` |
   | Timetable | **Repeat (cron)**, `0 2 * * *`, time zone `Asia/Seoul` |
   | Run as | `nightly-reports` |
   | Input | `month` = `2026-11`, `region` = `kr`. Clear `sendReminders`. Tick `supplier` |

   The fake portal has a supplier report only for `2026-10` and `2026-11`. So the
   input names the month.

4. Read the session record of the connection with the owner cookie of step 4. Write
   down `updatedAt`:

       curl -s -b cookies.txt http://localhost:8080/v1/browser-connections/supplier-portal | jq .session

5. Click **Fire now** in the row of `nightly-kr-report`. Then open the run of the
   newest firing.

- [ ] The run has the trigger `schedule` and the workflow version `6`.
- [ ] The run waits with the question `Publish the kr report for 2026-11?`. The
      question ends with the table `Supplier report for 2026-11` and
      `Total amount: 5600`.
- [ ] `.zelkova/reports/supplier/2026-11.csv` holds the rows of `Widget A` and
      `Widget B`.
- [ ] The command of part 4 now shows a newer `updatedAt` and `updatedBy: null`. The
      portal gave a new cookie, and the run saved it.
- [ ] As Bob, **Inbox** shows the run. Approve it. The run succeeds, and
      `.zelkova/reports/monthly/kr/2026-11.md` ends with the supplier table.

## 9. The portal ends the session, and the morning check fails

1. Stop `pnpm run portal` with Ctrl+C. Start it again with the same command. The new
   portal does not know the old session.
2. Do one of these as the owner:
   - Wait until 07:00 in `Asia/Seoul`.
   - Move the due time of the check to now:

         docker exec zelkova-m7-pg psql -U postgres -d zelkova_dev -c \
           "update schedules set next_due_at = now() where name = 'browser:supplier-portal'"

3. Wait 30 seconds. The scheduler looks for due times every 15 seconds.

- [ ] The page of the connection shows the status **Expired**, the time of the expiry
      and a last check that failed.
- [ ] As Alice, **Inbox** shows the connection `supplier-portal`, and a run of the
      check that waits with `Log in to supplier-portal again.`
- [ ] In Slack, Alice has one direct message `Log in to supplier-portal again.` with
      the link `http://localhost:8080/connections/supplier-portal/login`.

## 10. The next report waits, and Alice logs in in the console

1. As the owner, click **Fire now** in the row of `nightly-kr-report` again. Open the
   run of the newest firing.

- [ ] The run waits with `Log in to supplier-portal again.` and a **Log in** link. It
      has no answer form.
- [ ] As Alice, **Inbox** shows the two runs: the check and the report.
- [ ] Slack has no second direct message. One expiry gives one notice.

Then do these steps as Alice:

1. In **Inbox**, click **Log in**. The login view opens.
2. Click the screen. Type the user name and the password of step 2, and click
   **Log in**.
3. Type the one-time code `246810`, and click **Continue**. This is the second factor
   of the portal.

- [ ] The view saves the session, and opens the page of the connection. The page says
      that the login is complete, and shows the status **Active**.
- [ ] The run of the check succeeds.
- [ ] The report run continues, and it waits for Bob with the supplier table.
- [ ] The steps of the report run show `load-sales` with one attempt. The step
      `supplier-report` ran again after the login.
- [ ] **Logs** shows the admin entry `browser.login-view` with the result `saved`.
- [ ] As Bob, approve the report. The run succeeds.

## 11. Bob cannot run the report with the portal

As Bob, open **Workflows**, and start `monthly-sales-report` with `month` = `2026-11`,
`region` = `kr` and `supplier` ticked.

- [ ] The run fails with `permission_denied`.
- [ ] **Logs** shows an `access.denied` entry of the run that names `supplier:read`.
- [ ] The command of step 8, part 4, shows the same `updatedAt` as after step 10. The
      run opened no browser context.

Bob has no role `supplier-reader`, so the first check refuses `supplier:read`. The code
declares the roles, so the console cannot make a role with only `supplier:read`. The
automated test gives Bob such a test role. Its `access.denied` entry then names only
`connections:supplier-portal`.

## 12. Check the leave-out lists

Read the part "Leave out" of each milestone 7 issue. Compare each list with the list of
`WHITEPAPER.md` (tag `v0.11.0`) for milestone 7.

- [ ] Each item of each list is in the whitepaper list, or it names a later milestone
      that the whitepaper names.

## 13. Record the result

Write a comment on issue #420 with these items:

- the date, the commit and the version of the Playwright image of the worker;
- the result of each check above;
- each problem that you found.

## Clean up

1. Stop the Slack adapter service, `pnpm run dev:supplier` and `pnpm run portal` with
   Ctrl+C.
2. Stop the worker: `docker rm -f zelkova-m7-worker`.
3. Delete `cookies.txt`. It holds a session cookie of the owner.
4. Stop and delete the PostgreSQL container: `docker rm -f zelkova-m7-pg`.
5. If you do not need the reports, delete `.zelkova/reports/monthly` and
   `.zelkova/reports/supplier`.
