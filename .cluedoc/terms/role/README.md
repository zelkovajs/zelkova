---
title: Role
sources:
  - packages/core/src/access/
  - packages/core/src/identity/
---

# Role

| | System role | Application role |
| --- | --- | --- |
| Names | owner, admin, member | the names in the roles file |
| Grants | the built-in administrative permissions | application permissions only |
| Each account holds | exactly one | zero or more |
| Changed by | an owner, in a session | an administrator with `zelkova:roles` |

## Abstract

A role is a named list of permissions that an account holds.

## Introduction

Access management turns the roles of an account into its effective permissions. Identity stores which roles each account holds. The roles file of the application defines the application roles.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Permission](../permission/README.md) — a related term.
- [Account](../account/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Application and command line](../../features/application/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Console](../../features/console/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [Identity](../../features/identity/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [Web server](../../features/web-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### The system roles

- A **member** gets no administrative permission.
- An **admin** gets the administrative permissions for accounts, roles, schedules, adapters, models, secrets, all runs and logs.
- An **owner** gets the permissions of an admin and the permission to manage admins.

A service account always has the system role "member".

### The application roles

An application role grants only permissions that a workflow, a tool, an operation, a model or a browser connection declares. If an account holds a role that the roles file no longer defines, access management logs a warning and ignores the role.

## Conclusion

A system role gives administrative rights, and an application role gives rights to the work of the application.
