---
title: Account
sources:
  - packages/core/src/identity/
---

# Account

```mermaid
flowchart TB
    account["Account: kind, status, system role, application roles"]
    person["Person: email, password or passkey, session"]
    service["Service: a program with OAuth client credentials"]
    account -->|"kind"| person
    account -->|"kind"| service
    caller["Caller"] -->|"always names one"| account
    platform["Chat account on a platform"] -.->|"a link, not an account"| person
```

## Abstract

An account is the identity of a person or of a program in one Zelkova deployment.

## Introduction

Each run acts as an account, and each request has a caller with an account. Zelkova has no anonymous run. So the account decides which roles and permissions apply.

Identity keeps the accounts. A person gets an account only through an invitation. An administrator creates a service account.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Caller](../caller/README.md) — a related term.
- [Role](../role/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Application and command line](../../features/application/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [Identity](../../features/identity/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Logger](../../features/logger/README.md)
- [Scheduler](../../features/scheduler/README.md)
- [System store](../../features/system-store/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Web server](../../features/web-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### The two kinds

| | Person account | Service account |
| --- | --- | --- |
| Who | a person | a program, such as a CI job |
| Sign-in | password or passkey, then a session; OAuth for an MCP client | OAuth client credentials |
| System role | owner, admin or member | always member |
| Administrative permissions | yes, with a session | never |
| Answers a wait that requires a person | yes | no |

### The status

An account has one of three statuses: invited, active or suspended. Only an active account gets permissions. A suspension also cancels the unfinished runs of the account.

### Terms that are easy to confuse

- A **chat account** or a **platform user** is an identity on a chat platform, such as Slack. It is not an account. A link joins it to a person account.
- The **starter** of a run is the account that started the run.

## Conclusion

Each request and each run acts as exactly one account, of a person or of a service.
