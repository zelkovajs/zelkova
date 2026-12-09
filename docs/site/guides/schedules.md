# Run a workflow on a schedule

A schedule starts a workflow at set times, for example each night at 02:00 in
Seoul. An administrator manages each schedule through the web API or on the
[Schedules page](../concepts/console.md#schedules) of the console. A workflow does
not declare a schedule in its code.

## Create a schedule

Send `POST /v1/admin/schedules` with a session of an administrator. The caller needs
the permission `zelkova:schedules`. The roles `admin` and `owner` hold it. An OAuth
token, a service credential or a chat service adapter gets `403` with the reason
`session_required`.

The body holds these fields:

| Field | Value |
| --- | --- |
| `name` | A unique name, for example `nightly-sales-kr` |
| `workflow` | The name of the workflow |
| `input` | The input of each run. It must pass the input schema of the workflow |
| `when` | `{ "cron": "0 2 * * *", "timezone": "Asia/Seoul" }`, or `{ "at": "<ISO time>" }` for one run |
| `runAs` | The ID of the account of each run, usually a service account |
| `missed` | `skip` (the default) or `catch-up` |
| `overlap` | `skip` (the default), `queue` or `parallel` |
| `enabled` | `true` (the default) or `false` |

Zelkova checks the schedule when you save it. The answer is `400` with
`invalid_input` in these cases:

- the workflow does not exist;
- the input fails its schema;
- the cron expression or the time zone does not parse;
- the account in `runAs` is not active.

A one-off schedule disables itself after its run starts.

These routes manage the schedules:

| Route | Does |
| --- | --- |
| `GET /v1/admin/schedules` | Lists the schedules |
| `GET /v1/admin/schedules/workflows` | Lists each workflow with its input schema, also a workflow that you may not start |
| `GET /v1/admin/schedules/{id}` | Reads one schedule |
| `PATCH /v1/admin/schedules/{id}` | Changes some fields. A change of `when` or `enabled` computes the next due time from now |
| `DELETE /v1/admin/schedules/{id}` | Deletes the schedule and its firings |
| `POST /v1/admin/schedules/{id}/fire` | Starts one run now. The overlap policy does not apply, and the next due time does not change |
| `GET /v1/admin/schedules/{id}/firings` | Lists the firings, newest first, with the run ID or the error code |

A change can get `409 conflict` for one of two reasons:

- `changed`: a different change came first, for example a save by a different administrator or the suspension of the account in `runAs`.
- `firing_pending`: the change names `workflow`, `input` or `runAs`, and a firing has no run yet.

In both cases, read the schedule again. Then send the change again.

A module can keep a schedule of its own. Its record has a `managedBy` value, for
example `browser` for [the session check of a browser
connection](../concepts/secrets-and-connections.md#the-session-check-on-a-schedule).
`PATCH`, `DELETE` and `POST .../fire` get `409 conflict` with the reason `managed` for
such a record. Change it through its module instead. Each other record has
`managedBy: null`.

## The account of a scheduled run

A scheduled run acts as the account in `runAs`, with the permissions of that account
only. The administrator does not need the permissions of the workflow. When you save
the schedule, `runAs` must be an active account that may start the workflow. If it
may not, the answer is `403` with `permission_denied`, and the message names the
account.

Each run has the trigger `schedule`, and its caller arrives through `schedule`. The
`request` log entry of the run holds the ID of the schedule.

If the account later loses a permission, each firing fails with `permission_denied`.
The schedule keeps its timetable, and the firings show each failure. If an
administrator suspends the account, Zelkova disables each schedule of that account with
the reason `account-suspended`. A reactivation does not enable the schedules again.

## Time zones

A cron expression has five fields: minute, hour, day of the month, month and day of
the week. Zelkova reads it in the time zone of the schedule, an IANA name such as
`Europe/Berlin`. The default is `UTC`.

A clock change can skip a local time or repeat it:

- If the change skips the local time, the run starts at the next valid minute. For
  example, `30 2 * * *` in `Europe/Berlin` starts at 03:00 on the spring day.
- If the change repeats the local time, the run starts once, at the first occurrence.

## Missed and overlapping runs

Each instance checks the schedules every `scheduler.tick` (default `15s`). A due time
becomes missed when it is older than `scheduler.missedGrace` (default `5m`) at a
check. This occurs when no instance ran at that time.

| `missed` | A missed due time |
| --- | --- |
| `skip` | Starts no run. The firing has the outcome `skipped-missed` |
| `catch-up` | Starts a run, up to `scheduler.maxCatchUp` (default 10) at one check. The other missed due times are skipped |

The overlap policy applies when the previous run of the schedule has not ended:

| `overlap` | A due time while the previous run goes on |
| --- | --- |
| `skip` | Starts no run. The firing has the outcome `skipped-overlap` |
| `queue` | Waits. The run starts at the first check after the previous run ends. At most one due time waits, and Zelkova skips the others |
| `parallel` | Starts a run |

Each due time starts at most one run, also with several instances. Zelkova keeps the
firings for `scheduler.historyRetention` (default `90d`). The
[configuration reference](../reference/configuration.md) lists the four settings.

## Tests

In `createTestingModule`, the scheduler uses the clock of the test. So
`clock.advance` runs the checks of the scheduler, and each run that a check starts
moves before `advance` returns. The testing module sets `scheduler.tick` and
`scheduler.missedGrace` to `1h`. The `config` option can change them. The
[testing guide](./testing.md#test-a-schedule) shows how a test creates a schedule.
