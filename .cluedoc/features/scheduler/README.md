---
title: Scheduler
sources:
  - packages/core/src/scheduler/
  - packages/core/src/contracts/schedules.ts  # the wire types Schedule, Firing and FiringPage
  - packages/core/src/server/api.ts  # the routes of /v1/admin/schedules
  - packages/core/src/application.ts  # starts the scheduler after the chat session manager
  - SPECS.md  # section "Scheduled tasks"
  - docs/decisions/0004-schedules-client-credentials-and-slack.md  # the tick, and the clock-change rule
---

# Scheduler

```mermaid
flowchart LR
    admin["Administrator: a session with zelkova:schedules"]
    routes["/v1/admin/schedules"]
    subgraph scheduler["Scheduler"]
        adminM["SchedulerAdmin: checks on save"]
        tick["Tick: every scheduler.tick"]
        cron["nextDue: croner in UTC on local times"]
        fire["fire: one router call for each due time"]
    end
    schedules[("schedules: input encrypted")]
    firings[("schedule_firings")]
    router["Router: submit"]
    identity["Identity: account.suspended"]
    ret["Retention job"]

    admin --> routes --> adminM --> schedules
    tick -->|"claim: for update skip locked"| schedules
    tick --> cron
    tick -->|"firing rows"| firings
    tick --> fire -->|"caller runAs, via schedule, key id:due"| router
    fire -->|"run ID or error code"| firings
    identity -->|"disable, account-suspended"| schedules
    ret -->|"after scheduler.historyRetention"| firings
```

## Abstract

The scheduler starts [workflows](../../terms/workflow/README.md) at set times. An administrator manages each schedule as a record through the web API. On each tick, every [instance](../../terms/instance/README.md) claims the due schedules and applies the policies for missed and overlapping runs. Then it submits one ordinary request to the router for each due time.

## Introduction

A project needs runs at fixed times, for example a report each night at 02:00 in Seoul. Without a scheduler, an external service must call the web API and get through its access control. Issue #320 built the scheduler. Decision 0004 chose the tick of the spec over the scheduled workflows of DBOS. DBOS has no overlap policy, no limit on a catch-up and no firing record.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Workflow runs](../workflow-runs/README.md) — the router starts each scheduled run, with its checks.
- [Identity](../identity/README.md) — the [account](../../terms/account/README.md) of each [run](../../terms/run/README.md), and the event `account.suspended`.
- [Access management](../access-management/README.md) — the [permission](../../terms/permission/README.md) checks of the administrator and of the account in `runAs`.
- [System store](../system-store/README.md) — the encryption of the input, and the retention job.
- [Web server](../web-server/README.md) — the routes of `/v1/admin/schedules`.
- [Testing module](../testing-module/README.md) — `clock.advance` fires the ticks.
- [Console](../console/README.md#the-schedules-page) — the Schedules page calls the routes of `/v1/admin/schedules`. The permission `zelkova:schedules` is in `contracts/values.ts`, so the console can read it.

## Description

### A schedule

A schedule names a workflow, its input, when it fires and the account in `runAs`. `when` is a cron expression of five fields in an IANA time zone, or one time `at`. A one-off schedule disables itself after its due time.

The checks on save run in `check`. The workflow must exist, and the input must pass its schema. The cron expression and the time zone must parse. `runAs` must be an active account that may start the workflow now. A failed permission check gives `permission_denied`, and the message names the account. Each admin method needs `zelkova:schedules`. Each method that changes a schedule writes an `admin` log entry in its transaction. If a lost [data key](../../terms/data-key/README.md) encrypted the input, the view of the schedule has no input, and the field `lost` names the input (#683). Then a change needs a new input, else it fails with `invalid_input`. The method `workflows` gives each workflow with its input schema for `GET /v1/admin/schedules/workflows`, also a workflow that the actor may not start.

### The tick

```
 retryPending: each firing with no run ID ── router.submit again (same key)
        |
 claim transaction ─────────────────────────────────────────────────
 | select enabled schedules: next_due_at <= now or queued_due_at   |
 |   for update skip locked limit 50                               |
 | for each: list due times → missed? → overlap? → firing rows     |
 |           next_due_at, queued_due_at, enabled (one-off)         |
 ───────────────────────────────────────────────────────────────────
        |  commit
 fire: router.submit for each new 'started' row, then record run ID or error code
```

The router uses its own connection. An embedded PostgreSQL has one connection, so the router call comes after the commit. If an instance stops between the call and the record, the firing has no run ID. The next tick submits it again, and the idempotency key `<schedule id>:<due time ISO>` returns the first run.

| Policy | A due time older than `scheduler.missedGrace` |
| --- | --- |
| `missed: 'skip'` | `skipped-missed` |
| `missed: 'catch-up'` | fires, for the newest `scheduler.maxCatchUp`; the rest are `skipped-missed` |

| Policy | The previous run has not ended |
| --- | --- |
| `overlap: 'skip'` | `skipped-overlap` |
| `overlap: 'queue'` | the first due time waits in `queued_due_at`; each later one is `skipped-overlap` |
| `overlap: 'parallel'` | fires |

The previous run is `last_run_id`, read from the `runs` table in the claim transaction. A firing with no run ID also counts as unfinished. A due time that waits in `queued_due_at` never becomes missed.

### Records of a module

From milestone 7, a module can keep its own records through `ManagedSchedules`. The browser module keeps one record for the session check of each [browser connection](../../terms/browser-connection/README.md). The column `managed_by` names the module.

- `put` creates or replaces the record by its name, in the transaction of the module. It checks the timetable and the input, as `create` does. It skips the name rule and the permission check of `runAs`, and it writes no admin entry.
- A `put` that keeps the timetable keeps `next_due_at`. A `put` for an account that is not active leaves the record disabled with `account-suspended`.
- `update`, `remove` and `fireNow` refuse such a record with `conflict` and the reason `managed`. `list` and `get` show `managedBy`.
- The tick sends `managedBy` in the request. The router starts a built-in workflow only for that request, so `create` refuses a built-in workflow as an unknown workflow.

### Time

`nextDue` in `cron.ts` gives the rule of the spec. It runs croner in UTC on the local clock times of the zone, and `instantOf` maps each local time to an instant. A local time in a gap fires at the end of the gap. A local time that occurs twice fires once, at its first instant.

### Data

`schedules` holds the encrypted input and the timetable: `next_due_at`, `queued_due_at` and `last_run_id`. `schedule_firings` has one row for each due time, with the primary key `(schedule_id, due_at)`. So a second instance cannot record a due time again. The retention job deletes a firing at `purge_after`.

### Start, stop and suspensions

The application starts the scheduler last in step 7, so it stops first after the web server. The ticks use the clock of the application. On `account.suspended`, `pauseSchedulesOf` disables each schedule of the account with `paused_reason = 'account-suspended'`.

## Conclusion

The scheduler starts each run through the router, as the account of the schedule. So a scheduled run has the same checks, logs and limits as each other run.

## Reading Guide

- The tick, the admin methods and the firing: `packages/core/src/scheduler/scheduler.ts`.
- The clock-change rule: `packages/core/src/scheduler/cron.ts`.
- The settings: `packages/core/src/scheduler/settings.ts`.
- The tables: `packages/core/src/scheduler/migrations.ts`.
- The routes: the schedule routes in `packages/core/src/server/api.ts`.
- The tests: `packages/core/test/scheduler/` and the opt-in `packages/core/test/scheduler-postgres.test.ts`.
