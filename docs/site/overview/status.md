# Status and limits

Zelkova grows in milestones. Each milestone is a scenario that a person can run from
start to end. This page states which milestones are complete and what comes next. It
also states the main limits of this version, and the reason for each limit.

## The milestones

| Milestone | Scenario | Status |
| --- | --- | --- |
| 1. First run | A developer writes the report workflow, and runs it from the console | Complete |
| 2. Approval | Alice starts the report, and Bob approves it before the run saves it | Complete |
| 3. From an AI assistant | Alice runs the report from Claude, and approves the action of the model in the console | Complete |
| 4. Every night, and from Slack | The report runs on a schedule, and Alice starts it from a Slack thread | Complete |
| 5. Safe with real data | Restricted data stays with an approved model, budgets hold, and the secrets stay secret | Complete |
| 6. Running for a customer | An operator runs Zelkova for an organization, through crashes and upgrades | Complete |
| 7. Websites without an API | The nightly report also reads a supplier portal that has no API, and Alice logs in again when its session expires | Planned |

The [Getting started](../getting-started/index.md) pages follow the scenarios of
milestones 1 to 5.

## The parts of milestone 6

You can use these parts of milestone 6 now:

- two or more instances on one database, with the recovery of the runs of a lost
  instance;
- the health endpoints, a graceful shutdown and OpenTelemetry metrics;
- `zelkova check`;
- the container image of an application, and the rolling upgrade.

[Deploy an instance](../guides/deploy.md) states these parts.

The operator guides of milestone 6 are also available:

- [Arrangement A: run Zelkova in the cloud of the operator](../guides/arrangement-a.md);
- [Arrangement B: run Zelkova on an office server](../guides/arrangement-b.md);
- [Backup and restore](../guides/backup-and-restore.md);
- [Reach the office through Tailscale](../guides/tailscale.md).

The milestone 6 check by hand passed on 2026-12-11. All its instances ran on one
computer, and they used the `env` secret store.
[The result of the check](https://github.com/zelkovajs/zelkova/issues/618#issuecomment-7614972490)
lists each limit of the run.

On 2026-12-11, a check by hand of the Tailscale setup passed on a test tailnet with a
stand-in office. The milestone 6 check by hand used a test tailnet and the same
stand-in office. A real NAS and the maintenance path of arrangement B have no check
yet. The Tailscale guide states each part that the check did not cover.

The automated tests of the model adapter for OpenAI-compatible APIs use a fake API. The
milestone 5 check by hand passed with Ollama on 2026-12-09. A check by hand on
2026-12-08 also passed against OpenAI and vLLM.
[Use an OpenAI-compatible model](../guides/openai-compatible.md) states the adapter.

## Planned features

This version does not have these features.

| Feature | Milestone |
| --- | --- |
| The browser module, which uses a real browser to automate a website that has no API | 7 |
| A check of the 1Password secret store against a real vault. The store and its tests on a fake 1Password client are complete | 7 |
| More key services for the master key, such as AWS KMS and Vault | When somebody asks for them |
| An S3 storage adapter | When somebody asks for it |

## Production use

A production deployment needs a key service for the master key. The `env` provider
keeps the master key beside the database, so an instance refuses it when `NODE_ENV` is
`production`. Use the provider `gcp-kms` of Google Cloud KMS.
[The master key](../guides/master-key.md#the-rules-for-production) states the rule.

The automated tests of `gcp-kms` use a fake KMS. The milestone 5 check by hand passed
with a real Cloud KMS key on 2026-12-09.

## The limits of this version

Zelkova makes some trade-offs on purpose, so that it stays small.

| Area | Limit | Reason |
| --- | --- | --- |
| Data access | An adapter reaches each system with one connection secret. The permissions of Zelkova are the only check for each person | Identity stays small, and a run needs no sign-in of a person at its time of execution |
| Secrets | The default `database` secret store keeps each value in the database, encrypted with the data keys. Each instance of a deployment uses one store | A small organization needs no secret service. A store outside Zelkova, such as 1Password, keeps the credentials out of a copy of the database |
| Tenancy | One deployment serves one organization | The data of each organization stays in a deployment of its own |
| Execution | One process serves the requests and executes the runs. A long run keeps its place for its full time | You build, deploy and monitor one image |
| System store | PostgreSQL only | The queue, the saved steps and the stored results need its features |
| MCP | Only a client that supports the MCP Tasks extension can call a workflow | Zelkova supports only the latest version of the protocol |
| Progress | A client polls for the status of a run. Zelkova does not stream the progress | A poll is easier to build and to operate |
| Upgrades | A new workflow version cancels the unfinished runs of the old version, also the runs that wait for an approval | A run never continues under code that it did not start with |
| Steps | A step runs at least once. A tool that must not run twice fails the run, and does not try again | No system can guarantee one execution with an outside system |
| Approvals | Each call of a model to an action tool needs an approval, unless the workflow exempts the tool | Zelkova cannot know which text had an effect on a model |
| Logs | Zelkova writes most log entries in the background. A crash can lose the entries of the last second | The logs never slow a run or make it fail |
| MCP retries | If an MCP client sends a tool call again after a network failure, a second run can start | An MCP tool call has no idempotency key. The HTTP API has one |
| Email | Zelkova sends no email. An administrator gives each invitation link to the person | No mail service to configure or to secure |
