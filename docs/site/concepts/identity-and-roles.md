# Identity and roles

Identity knows who calls the instance. Access management decides what that caller
may do. Each run, each tool call and each model call has a caller.

## Accounts

An account is a person or a service. Each account has a status and one system role.
It can also hold application roles.

| Field | Values |
| --- | --- |
| kind | `person`, `service` |
| status | `invited`, `active`, `suspended` |
| system role | `owner`, `admin`, `member` |
| application roles | the names from the roles file |

A person signs in to the console with an email and a password. A session lasts 7
days by default. After 10 failed sign-ins in 15 minutes, identity refuses each
sign-in for that email for 15 minutes.

## Permissions

A permission is a string in the form `<namespace>:<action>`, for example `crm:read`.
A workflow, a tool, an operation of a data context and a model each declare the
permissions that they need. Each model has the permission `model:<name>`, for example
`model:default`.

Two namespaces have a special use:

- `model:` holds the permissions of the models.
- `zelkova:` holds the administrative permissions. Only a system role grants them.

## System roles

| System role | Grants |
| --- | --- |
| `member` | no administrative permission |
| `admin` | the administrative permissions for accounts, roles, schedules, adapters, models, secrets, all runs and logs |
| `owner` | the permissions of `admin`, and the permission to manage the administrators |

An administrative permission applies only to a person who signed in with a session.

## Application roles

The roles file of the application defines the application roles. Each role grants a
list of permissions. This roles file comes from the example project:

<<< ../../../examples/monthly-sales-report/src/roles.ts

At startup, access management checks the roles file. Each granted permission must
have a declaration in a workflow, a tool, an operation or a model. At least one role
must grant each declared permission. If a check fails, the instance does not start.
For a model permission without a role, access management gives only a warning.

In this version, `zelkova accounts create-owner --role <name>` is the only way to give
an account an application role. [The first run](../getting-started/first-run.md)
shows the command.

## Effective permissions

The effective permissions of a caller are the grants of its system role and of each
of its application roles. A suspended account has no permissions. The suspension also
cancels each unfinished run of the account.

If a caller lacks a permission, access management refuses the action with the error
code `permission_denied`. The error lists the missing permissions. Access management
also writes a log entry for each denial.

Access management computes the permissions again for each request and for each
execution of a run. So a role change applies from the next request.

## Related pages

- [Workflows and runs](./workflows-and-runs.md) explains the permissions of a
  workflow.
- [Secrets and connections](./secrets-and-connections.md) explains the permission
  for secrets.
