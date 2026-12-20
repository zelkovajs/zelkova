# Milestone 6: running for a customer, by hand

This checklist runs the milestone 6 scenario against real instances. The source of the
scenario is `WHITEPAPER.md` (tag `v0.11.0`), section Milestones, part "6. Running for a customer". Two
automated tests run the same scenario:

- `examples/monthly-sales-report/test/customer-scenario.test.ts` runs it on the testing
  module, with a fake KMS and one instance.
- `packages/core/test/instances-postgres.test.ts` runs two or three `zelkova start`
  processes on a local PostgreSQL server. It runs a `SIGKILL` during a run, a new
  workflow version, `zelkova migrate` and a rolling restart. It also checks the queue, the
  concurrency limit and the recovery of a run, also at a wait.

A person does each step. Record the result as a comment on issue #618.
[The comment on issue #618 about the run of 2026-12-11](https://github.com/zelkovajs/zelkova/issues/618#issuecomment-7614972490)
states the result and each difference from this checklist.

## What the run uses

| Part of the scenario | In this run |
| --- | --- |
| The operator's cloud, with two VMs | one Linux computer. Each instance is a Compose project with its own Tailscale sidecar |
| The PostgreSQL server of the operator | PostgreSQL 17 in Docker on the same computer. It publishes no port |
| The key service | a Cloud KMS key in a Google Cloud project that you own |
| The tailnet of the organization | a tailnet that you own |
| The office NAS | the stand-in office of trial 0010: a database on the office network, behind a Tailscale subnet router |
| The self-hosted model | Ollama in Docker on the same computer |
| The office server of arrangement B | a second Compose project on the same computer |

The user decided on 2026-12-10 to use the stand-in office of #610, not a real NAS. The
result comment lists these limits of the run:

- The office is the stand-in office of trial 0010, not a real NAS. The CRM data comes
  from its database through the tailnet. The reports go to a directory on the computer.
- All the instances run on one computer.
- The instances do not use 1Password. They use the `env` secret store, so `NODE_ENV` is
  not `production`. The 1Password trial (#589) checks the secret store.
- The new version of step 11 has the same code with a new image tag. The opt-in test
  checks a new workflow version.

The checklist uses these people. Use a different browser profile or a private window
for each person. A browser keeps one session cookie for each host, also across ports.

| Person | Email | Role | Does |
| --- | --- | --- | --- |
| The owner | `owner@example.com` | the system role `owner` | enrolls TOTP, invites the others and sets the secret |
| Alice | `alice@example.com` | `sales-analyst` | starts the reports |
| Bob | `bob@example.com` | `report-approver` | approves the reports |

Arrangement B is a different organization. Use two new browser profiles for its owner
and its Bob.

## What you need

- Linux with Docker, Docker Compose 2.24.4 or later, and `/dev/net/tun`. A Tailscale
  sidecar in kernel mode needs the TUN device. The override file uses `!override` of
  Compose 2.24.4.
- A clone of this repository.
- `curl`, `jq`, `openssl` and `sudo`.
- A Google Cloud project that you own, with a billing account, and the `gcloud` CLI. Do
  not use a project of your company. A KMS key costs a small amount each month.
- A tailnet that you own, with the Admin role. Do not use the tailnet of a customer.
- An authenticator app for TOTP, for example on a phone.
- About 10 GB of disk for the images and the Ollama model.

The model `llama3.1` on a CPU takes some minutes for each draft. Some steps use that time.

Do not put a secret in a file or in a command line. Each step that needs a secret
reads it with `read -rs`, or makes a random one in a shell variable. Do not paste the
output of `tailscale status`, `docker compose config` or `docker inspect` into an issue.
That output can hold a key, a password or the name of your tailnet.

## 1. Prepare the shell

Use one terminal for all the steps. Replace `<repository>` with the absolute path of
your clone, and `<project>` with the ID of your Google Cloud project:

    export REPO=<repository>
    export M6_PROJECT=<project>
    export M6_DIR="$HOME/zelkova-m6"
    mkdir -m 0700 "$M6_DIR"
    mkdir "$M6_DIR/reports"
    sudo chown 65532 "$M6_DIR/reports"
    export M6_PG_PASSWORD="$(openssl rand -hex 16)"

The instance runs as the user `nonroot` (UID 65532), so that user owns the directory of
the reports.

## 2. Build the image

Run this command at the root of the repository:

    docker build -t monthly-sales-report:m6-1 -f examples/monthly-sales-report/Dockerfile .

- [ ] `docker image ls monthly-sales-report` lists the tag `m6-1`.

## 3. Create the KMS keys and the service account

Arrangement A uses the key `master`. The organization of arrangement B has the key
`office`. Run these commands:

    gcloud services enable cloudkms.googleapis.com --project "$M6_PROJECT"
    gcloud kms keyrings create zelkova-m6 --location europe-west3 --project "$M6_PROJECT"
    for key in master office; do
      gcloud kms keys create "$key" --keyring zelkova-m6 --location europe-west3 \
        --purpose encryption --project "$M6_PROJECT"
    done
    gcloud iam service-accounts create zelkova-m6 --project "$M6_PROJECT"
    export M6_SA="zelkova-m6@$M6_PROJECT.iam.gserviceaccount.com"
    for key in master office; do
      gcloud kms keys add-iam-policy-binding "$key" --keyring zelkova-m6 \
        --location europe-west3 --member "serviceAccount:$M6_SA" \
        --role roles/cloudkms.cryptoKeyEncrypterDecrypter --project "$M6_PROJECT"
    done

The instances do not run on Google Cloud, so they need the key file of the service
account. The guide of arrangement B states the same file. Make it, and let only the
user `nonroot` read it:

    gcloud iam service-accounts keys create "$M6_DIR/gcp-service-account.json" --iam-account "$M6_SA"
    sudo chown 65532 "$M6_DIR/gcp-service-account.json"
    sudo chmod 0400 "$M6_DIR/gcp-service-account.json"

If an organization policy refuses the key file, use a project with no organization.

- [ ] `gcloud kms keys list --keyring zelkova-m6 --location europe-west3 --project "$M6_PROJECT"`
      lists `master` and `office`.

## 4. Connect the stand-in office

Open the admin console of Tailscale, and go to **Access controls**. Merge these entries
into the policy. Do not replace the whole policy:

```json
{
  "tagOwners": {
    "tag:zelkova": ["autogroup:admin"],
    "tag:zelkova-trial-router": ["autogroup:admin"]
  },
  "grants": [
    { "src": ["tag:zelkova"], "dst": ["10.210.0.20/32"], "ip": ["tcp:15432"] }
  ],
  "autoApprovers": {
    "routes": { "10.210.0.0/24": ["tag:zelkova-trial-router"] }
  }
}
```

If the policy still has the default rule that allows all traffic, step 15 fails. Remove
that rule only in a test tailnet.

Make two auth keys in **Settings** > **Keys**. Turn on **Pre-approved** if device
approval is on:

| Key | Reusable | Ephemeral | Expiry | Tag |
| --- | --- | --- | --- | --- |
| the router key | no | yes | 1 day | `tag:zelkova-trial-router` |
| the instance key | yes | no | 1 day | `tag:zelkova` |

The guide of arrangement A makes one key for each instance. This run makes one reusable
key for its three instances.

Start the stand-in office. Paste the router key, and press Enter:

    cd "$REPO/trials/0010-tailscale"
    read -rs TS_AUTHKEY_ROUTER && export TS_AUTHKEY_ROUTER
    # compose.yaml needs a value. No service of this step uses it.
    export TS_AUTHKEY_OPERATOR=unused
    docker compose --profile tailnet up -d router
    docker compose exec -T office-db psql -U trial -d office -v ON_ERROR_STOP=1 \
      < "$REPO/examples/monthly-sales-report/sql/sales.sql"

The run of 2026-12-11 saw no automatic approval of the route. The policy held the
`autoApprovers` entry before the router started, and the router key had the tag. No run
found the cause. If the route waits for an approval, approve it by hand. In **Machines**,
open the menu of `trial-office-router`, and select **Edit route settings**.

- [ ] **Machines** shows `trial-office-router` with the tag `tag:zelkova-trial-router`.
- [ ] **Machines** shows its route `10.210.0.0/24` as approved.
- [ ] The result records who approved the route: `autoApprovers` or a person.

## 5. Start PostgreSQL and Ollama

Both containers join the network `zelkova-m6`. Neither container publishes a port:

    docker network create zelkova-m6
    POSTGRES_PASSWORD="$M6_PG_PASSWORD" docker run -d --name zelkova-m6-pg \
      --network zelkova-m6 -e POSTGRES_USER=zelkova -e POSTGRES_PASSWORD \
      -e POSTGRES_DB=zelkova postgres:17
    docker run -d --name zelkova-m6-ollama --network zelkova-m6 \
      -e OLLAMA_CONTEXT_LENGTH=32768 -v zelkova-m6-ollama:/root/.ollama ollama/ollama
    docker exec zelkova-m6-ollama ollama pull llama3.1

The context of 32,768 tokens is the `contextTokens` of the model `private` in the
example.

- [ ] `docker exec zelkova-m6-pg psql -U zelkova -d zelkova -c 'select 1'` prints one row.
- [ ] `docker exec zelkova-m6-ollama ollama list` lists `llama3.1`.

## 6. Write the files of the instances

The file `zelkova.env` holds the settings of each instance. It holds no secret. The
password of the stand-in office database is a throwaway password of trial 0010:

    cat > "$M6_DIR/zelkova.env" <<EOF
    ZELKOVA_MASTER_KEY_PROVIDER=gcp-kms
    ZELKOVA_MASTER_KEY_REF=projects/$M6_PROJECT/locations/europe-west3/keyRings/zelkova-m6/cryptoKeys/master
    GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/gcp-service-account.json
    ZELKOVA__SERVER__PUBLIC_URL=http://localhost:8081
    ZELKOVA__SERVER__ALLOWED_ORIGINS=http://localhost:8082,http://localhost:8083
    ZELKOVA__APP__CRM__HOST=10.210.0.20
    ZELKOVA__APP__CRM__PORT=15432
    ZELKOVA__APP__CRM__DATABASE=office
    ZELKOVA__APP__CRM__USER=trial
    ZELKOVA_SECRET__CRM_DB=trial-db-only
    ZELKOVA__APP__PRIVATE_MODEL__BASE_URL=http://zelkova-m6-ollama:11434/v1
    ZELKOVA__APP__REPORTS__MOUNT=/mnt/reports
    EOF

The file `m6.yaml` changes the Compose file of arrangement A for this computer:

    cat > "$M6_DIR/m6.yaml" <<'EOF'
    services:
      tailscale:
        # The second network reaches PostgreSQL and Ollama on this computer.
        networks: [default, m6]
        # Each instance publishes its own port, on the loopback address only.
        ports: !override
          - 127.0.0.1:${M6_PORT:?Set M6_PORT.}:8080
      app:
        env_file: !override
          - ${M6_DIR:?Set M6_DIR.}/zelkova.env
        environment:
          ZELKOVA_APP_VERSION: ${M6_APP_VERSION:?Set M6_APP_VERSION.}
          ZELKOVA_DATABASE_URL: postgres://zelkova:${M6_PG_PASSWORD:?Set M6_PG_PASSWORD.}@zelkova-m6-pg:5432/${M6_DATABASE:-zelkova}
        volumes:
          - ${M6_DIR}/gcp-service-account.json:/run/secrets/gcp-service-account.json:ro
          - ${M6_DIR}/reports:/mnt/reports
    networks:
      m6:
        external: true
        name: zelkova-m6
    EOF

Then define two shell functions. `instance <id> <port> <command>` runs Docker Compose for
one instance. `m6_run <command>` runs a one-off container of the image:

    export ZELKOVA_IMAGE=monthly-sales-report:m6-1 M6_APP_VERSION=1
    instance() {
      ZELKOVA_INSTANCE_ID="m6-$1" M6_PORT="$2" docker compose -p "zelkova-m6-$1" \
        --project-directory "$M6_DIR" \
        -f "$REPO/examples/deployment/arrangement-a/compose.yaml" -f "$M6_DIR/m6.yaml" "${@:3}"
    }
    m6_run() {
      ZELKOVA_DATABASE_URL="postgres://zelkova:$M6_PG_PASSWORD@zelkova-m6-pg:5432/${M6_DATABASE:-zelkova}" \
        docker run --rm --network zelkova-m6 --env-file "$M6_DIR/zelkova.env" -e ZELKOVA_DATABASE_URL \
        -v "$M6_DIR/gcp-service-account.json:/run/secrets/gcp-service-account.json:ro" \
        "$ZELKOVA_IMAGE" "$@"
    }
    psql_m6() {
      docker exec zelkova-m6-pg psql -U zelkova -d "${M6_DATABASE:-zelkova}" -c "$1"
    }

## 7. Arrangement A: migrate, create the owner, and start two instances

Apply the migrations with a one-off container. Then check the instance settings:

    m6_run migrate
    m6_run check
    m6_run accounts create-owner --email owner@example.com --name Owner

- [ ] `migrate` lists the migrations that it applied.
- [ ] `check` ends with the exit code 0. It reads the key in Cloud KMS.
- [ ] `create-owner` prints an invitation URL on `http://localhost:8081`. Write it down.

Start instance A on port 8081 and instance B on port 8082. Paste the instance key, and
press Enter:

    read -rs TS_AUTHKEY && export TS_AUTHKEY
    instance a 8081 up -d
    instance b 8082 up -d

Make each sidecar again without the key. The state volume keeps the device:

    unset TS_AUTHKEY
    instance a 8081 up -d
    instance b 8082 up -d

- [ ] `curl -fsS http://127.0.0.1:8081/readyz` prints
      `{"status":"ready","checks":{"store":"ok","migrations":"ok"}}`.
- [ ] `curl -fsS http://127.0.0.1:8082/readyz` prints the same.
- [ ] **Machines** shows `m6-a` and `m6-b` with the tag `tag:zelkova`.
- [ ] `psql_m6 "select master_key_provider, master_key_ref from data_keys"` prints `gcp-kms`
      and the key `master`.

## 8. The owner sets up the organization

Do step 6 of `docs/milestones/5-safe-with-real-data.md` with the invitation URL of
step 7. The owner then has a session with TOTP on `http://localhost:8081`.

Do these steps as the owner:

1. On the page **Secrets**, set the name `connection.crm-db`, the kind `connection` and
   the reference `ZELKOVA_SECRET__CRM_DB`.
2. On the page **Models**, allow `private`.
3. On the page **People**, invite Alice with the system role `member`. In her row,
   assign `sales-analyst`.
4. Invite Bob with the system role `member`. In his row, assign `report-approver`.

Alice and Bob each open their invitation URL and set a password.

The instances open the adapters at startup. So restart both instances:

    instance a 8081 restart app
    instance b 8082 restart app

- [ ] `instance a 8081 logs --since 2m app | grep -c 'crm-db'` prints `0`. No line
      after the restart says that the adapter `crm-db` is unavailable.
- [ ] The page **System** shows the provider `gcp-kms` and two live instances, `m6-a`
      and `m6-b`, with the version `1`.

## 9. The report reads the office data through the tailnet

Do this step as Alice. Open **Workflows**, and start `monthly-sales-report` with these
values:

| Field | Value |
| --- | --- |
| `month` | `2026-11` |
| `region` | `kr` |
| `sendReminders` | off |

Wait for the draft of Ollama. Then Bob approves the run in his **Inbox**.

- [ ] The draft names Acme, Hanbit and Sejong. These rows come from `10.210.0.20` in the
      stand-in office.
- [ ] The run succeeds, and `sudo cat "$M6_DIR/reports/monthly/kr/2026-11.md"` shows the draft.

This is the first half of deployment test 7. Step 15 does the second half.

## 10. An instance is killed during a run, and the other instance finishes it

Alice starts the report again with the month `2026-11` and the region `us`. Copy the
run ID from the address of the run page. While the run drafts, find its instance:

    export RUN=<run ID>
    psql_m6 "select executor_id from dbos.workflow_status where workflow_uuid = '$RUN'"

The command prints `m6-a` or `m6-b`. Send `SIGKILL` to that instance. For `m6-b`, use
`instance b 8082 kill app`:

    instance a 8081 kill app

The other instance finds the killed instance lost after `runtime.instanceTimeout`
(60 seconds). Then it recovers the run. Repeat the first command until it prints the
other instance. Use the console of the other instance from now, for example
`http://localhost:8082`.

- [ ] The page **System** of the other instance shows the killed instance as `lost`.
- [ ] The log of the other instance has the line
      `The sweeper recovered the runs of an instance.` For B, read it with
      `instance b 8082 logs app`.
- [ ] The run drafts again, and then it waits for Bob.
- [ ] Bob approves the run on the other instance. The run succeeds, and
      `$M6_DIR/reports/monthly/us/2026-11.md` exists.
- [ ] This command prints `load-sales` with the count `1`. The step before the kill did
      not run again:

      psql_m6 "select name, count(*) from logs where run_id = '$RUN' and kind = 'step' group by name"

Start the killed instance again with `instance a 8081 up -d app`. Write down the time
from the kill to the recovery.

## 11. A new version rolls out while runs wait for an approval

Alice starts two reports: `2026-11` for `kr`, and `2026-10` for `kr`. Wait until both
runs wait for Bob. Bob does not answer yet.

The new version is the same code with a new image tag and a new application version:

    docker tag monthly-sales-report:m6-1 monthly-sales-report:m6-2
    export ZELKOVA_IMAGE=monthly-sales-report:m6-2 M6_APP_VERSION=2
    m6_run migrate

Replace the instances one at a time. Before the next one, wait until `/readyz` of the
new instance answers `200`:

    instance a 8081 up -d app
    curl -fsS http://127.0.0.1:8081/readyz
    instance b 8082 up -d app
    curl -fsS http://127.0.0.1:8082/readyz

- [ ] `migrate` prints `The database has no pending migrations.`
- [ ] Between the two replacements, the page **System** shows the versions `1` and `2`.
- [ ] After the second replacement, both runs still wait. Bob approves both, and both
      succeed.
- [ ] For each run, the command of step 10 prints `load-sales` with the count `1`.

The opt-in test checks a new workflow version: `zelkova migrate` cancels each waiting
run of the old version with the reason `upgrade`.

## 12. Router test 3: ten runs on three instances

Start a third instance, C, on port 8083. Paste the instance key again:

    read -rs TS_AUTHKEY && export TS_AUTHKEY
    instance c 8083 up -d
    unset TS_AUTHKEY
    instance c 8083 up -d

Sign Alice in with `curl`, and keep her session cookie in a shell variable. Paste the
password of Alice, and press Enter:

    read -rs ALICE_PASSWORD
    ALICE_COOKIE="$(printf '{"email":"alice@example.com","password":"%s"}' "$ALICE_PASSWORD" \
      | curl -s -o /dev/null -D - -H 'Origin: http://localhost:8081' \
          -H 'Content-Type: application/json' --data @- http://localhost:8081/auth/sign-in/email \
      | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\).*/\1/p' | paste -sd ';' -)"
    unset ALICE_PASSWORD

Start ten runs of `read-report` at once. The cookie goes to `curl` through its
standard input, so no process list shows it:

    for i in $(seq 10); do
      printf 'header = "Cookie: %s"\n' "$ALICE_COOKIE" | curl -s --config - \
        -H 'Origin: http://localhost:8081' -H 'Content-Type: application/json' \
        -d '{"input":{"month":"2026-11","region":"kr"}}' \
        http://localhost:8081/v1/workflows/read-report/runs | jq -r .id &
    done; wait

List each run, its instance and the step entries of its log:

    psql_m6 "select r.id, r.status, w.executor_id,
      (select count(*) from logs l where l.run_id = r.id and l.kind = 'step') as steps
      from runs r join dbos.workflow_status w on w.workflow_uuid = r.id
      where r.workflow = 'read-report' order by r.created_at"

- [ ] The command prints ten rows. Each row has the status `succeeded` and one step.
- [ ] Write down how many runs each instance executed.

Router test 4 needs a workflow with a `concurrency` limit, and the example has none.
The opt-in test runs it.

## 13. Deployment test 8: back up and restore while a run waits

Alice starts the report for `2026-11` and `eu`. Wait until the run waits for Bob. Copy
its run ID. Then make a backup:

    export RUN=<run ID>
    docker exec zelkova-m6-pg pg_dump -U zelkova --format=custom zelkova > "$M6_DIR/backup.dump"

Bob approves the run now. The approval comes after the backup.

Then do the restore of [Backup and restore](../site/guides/backup-and-restore.md#restore-a-backup):

    instance a 8081 stop app
    instance b 8082 stop app
    instance c 8083 stop app
    docker exec zelkova-m6-pg createdb -U zelkova zelkova_restored
    docker exec -i zelkova-m6-pg pg_restore -U zelkova --no-owner --dbname=zelkova_restored \
      < "$M6_DIR/backup.dump"
    export M6_DATABASE=zelkova_restored
    m6_run migrate
    psql_m6 "select id, workflow, workflow_version, status, created_at from runs
      where status in ('queued', 'running', 'waiting') order by created_at"
    instance a 8081 up -d app
    instance b 8082 up -d app
    instance c 8083 up -d app

- [ ] Before the restore, the run succeeded on the old database.
- [ ] The list of unfinished runs has the run of `$RUN` with the status `waiting`.
- [ ] After the start, the run waits again. Bob finds it in his **Inbox**.
- [ ] Bob approves it again, and the run succeeds.
- [ ] The command of step 10 prints `load-sales` with the count `1`. No step before the
      wait ran again.

The instances stay on `zelkova_restored` for the next steps.

## 14. Arrangement B: the same application on an office server

The office server is a second Compose project in `$M6_DIR/office`. It uses the
`compose.yaml` of a new project, and the key `office`. Its organization is a new one:

    mkdir "$M6_DIR/office" "$M6_DIR/office/reports"
    sudo chown 65532 "$M6_DIR/office/reports"
    cp "$REPO/packages/create-zelkova/template/compose.yaml" "$M6_DIR/office/"
    cd "$M6_DIR/office"

The file `compose.override.yaml` is the file of the guide, with these changes. It uses
no 1Password, so it does not set `NODE_ENV` to `production`. It sets the values of the
example, and it joins the network of Ollama:

    cat > compose.override.yaml <<'EOF'
    services:
      app:
        environment:
          ZELKOVA__SERVER__PUBLIC_URL: http://localhost:8080
          ZELKOVA_MASTER_KEY_PROVIDER: gcp-kms
          ZELKOVA_MASTER_KEY_REF: ${ZELKOVA_MASTER_KEY_REF:?Set ZELKOVA_MASTER_KEY_REF.}
          GOOGLE_APPLICATION_CREDENTIALS: /run/secrets/gcp-service-account.json
          ZELKOVA__APP__CRM__HOST: db
          ZELKOVA__APP__CRM__USER: postgres
          ZELKOVA_SECRET__CRM_DB: ${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD.}
          ZELKOVA__APP__PRIVATE_MODEL__BASE_URL: http://zelkova-m6-ollama:11434/v1
          ZELKOVA__APP__REPORTS__MOUNT: /mnt/reports
        volumes:
          - ../gcp-service-account.json:/run/secrets/gcp-service-account.json:ro
          - ./reports:/mnt/reports
        networks: [private, m6]
    networks:
      m6:
        external: true
        name: zelkova-m6
    EOF

Start the office server. The image is on this computer, so do not run
`docker compose pull`:

    export POSTGRES_PASSWORD="$(openssl rand -hex 16)"
    export ZELKOVA_MASTER_KEY_REF="projects/$M6_PROJECT/locations/europe-west3/keyRings/zelkova-m6/cryptoKeys/office"
    docker compose up -d db
    docker compose exec -T db createdb -U postgres crm
    docker compose exec -T db psql -U postgres -d crm -v ON_ERROR_STOP=1 \
      < "$REPO/examples/monthly-sales-report/sql/sales.sql"
    docker compose run --rm app migrate
    docker compose up -d
    docker compose run --rm app accounts create-owner --email owner@example.com --name Owner

Do step 8 of this checklist in the new browser profiles, with these changes:

- Use the invitation URL of the command above. The console is at `http://localhost:8080`.
- Restart the instance with `docker compose restart app`.

Then Alice of this organization starts the report for `2026-11` and `us`. Bob of this
organization approves it.

- [ ] `curl -fsS http://127.0.0.1:8080/readyz` prints the status `ready`.
- [ ] `docker compose exec db psql -U postgres -d zelkova -c "select master_key_ref from data_keys"`
      prints the key `office`.
- [ ] The run succeeds, and `sudo cat reports/monthly/us/2026-11.md` shows the draft.
- [ ] The accounts of arrangement A cannot sign in at `http://localhost:8080`.
- [ ] The backup command of step 6 of the guide makes a file:

      docker compose exec -T db pg_dump -U postgres --format=custom zelkova > "$M6_DIR/office-backup.dump"

Optional: check the maintenance path of arrangement B with step 9 of
`trials/0010-tailscale/README.md`. That step needs the router of step 4 and a second
device in your tailnet.

Run `cd "$REPO"` at the end of this step.

## 15. Deployment test 7: a port with no grant

In **Access controls**, remove the grant to `10.210.0.20/32` of step 4. Then restart
the instances of arrangement A, and Alice starts the report for `2026-11` and `kr`:

    instance a 8081 restart app
    instance b 8082 restart app
    instance c 8083 restart app

- [ ] The run fails with the code `timeout` in the step `load-sales`. The message
      states that the PostgreSQL operation `salesByMonth` did not connect in time.

Add the grant again. Write down the time from the start of the run to the failure.

## 16. Check the leave-out lists

Read the part "Leave out" of each milestone 6 issue. Compare each list with the list of
`WHITEPAPER.md` (tag `v0.11.0`) for milestone 6: "Everything in Limitations and future work".

- [ ] Each item of each list is in that list, or it names a later milestone.
- [ ] No step of this checklist uses AWS KMS, Vault, the S3 adapter or a cloud database.

## 17. Record the result

Write a comment on issue #618 with these items:

- the date, the commit, and the Ollama model;
- the result of each check above, and each time that you wrote down;
- the limits of the run from part "What the run uses";
- each problem that you found.

Do not paste a key, a password, a device address or the name of your tailnet.

## Clean up

1. Stop and remove the instances, the office server and the stand-in office. Remove
   their volumes too:

       instance a 8081 down --volumes
       instance b 8082 down --volumes
       instance c 8083 down --volumes
       (cd "$M6_DIR/office" && docker compose down --volumes)
       (cd "$REPO/trials/0010-tailscale" && docker compose --profile tailnet down --volumes --remove-orphans --rmi local)
       docker rm -f zelkova-m6-pg zelkova-m6-ollama
       docker volume rm zelkova-m6-ollama
       docker network rm zelkova-m6
       docker image rm monthly-sales-report:m6-1 monthly-sales-report:m6-2

2. Remove the variables and the files. The directory holds the key file, the backups
   and the reports:

       unset TS_AUTHKEY_ROUTER TS_AUTHKEY_OPERATOR ALICE_COOKIE M6_PG_PASSWORD POSTGRES_PASSWORD
       sudo rm -rf "$M6_DIR"

3. In the admin console of Tailscale, remove the devices `m6-a`, `m6-b`, `m6-c` and
   `trial-office-router`. Revoke both auth keys. Remove the entries of step 4 from the
   policy.

4. Delete the service account. This also deletes its key. Then destroy each key version,
   because a key version costs money each month:

       gcloud iam service-accounts delete "$M6_SA" --project "$M6_PROJECT"
       for key in master office; do
         gcloud kms keys versions destroy 1 --key "$key" --keyring zelkova-m6 \
           --location europe-west3 --project "$M6_PROJECT"
       done

5. Check that nothing remains. Each command prints no line:

       docker ps -a --format '{{.Names}}' | grep -E 'zelkova-m6|trial-0010'
       docker network ls --format '{{.Name}}' | grep -E 'zelkova-m6|trial-0010'
