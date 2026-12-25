---
title: Terms
---

# Terms

```
terms/
├── account                  who acts
├── caller                   the account of one request
├── role                     a list of permissions
├── permission               the right to do one action
├── workflow                 the code of a job
├── run                      one execution of a workflow
├── step                     a durable part of a run
├── section                  a named part of a workflow, for the diagram
├── wait                     a question that stops a run
├── tool                     a checked call to data
├── data context             domain operations over adapters
│   └── file context         files under routed paths
├── operation                one domain action of a data context
├── adapter operation        one listed action of a database adapter
├── adapter                  the link to one outside system
│   ├── database adapter     listed adapter operations
│   │   └── browser adapter  scripts on a website
│   ├── storage adapter      files
│   ├── model adapter        one model API
│   ├── chat service adapter one chat platform
│   └── secret store         the values of the secrets
├── browser connection       one login to a website
├── master key               wraps the data keys
├── data key                 encrypts the data
└── instance                 one running process
```

## Abstract

The term index lists each word that has a specific meaning in the papers of Zelkova. Each entry defines one term and compares it with the terms that are easy to confuse with it.

## Introduction

The papers use one word for one meaning. A feature paper links the first use of each term to its entry. Read an entry when the use of a word in a paper is not clear. Also read it when two words seem to mean the same thing.

## Related Work

- [Zelkova](../README.md) — the root paper.
- [Account](account/README.md)
- [Caller](caller/README.md)
- [Role](role/README.md)
- [Permission](permission/README.md)
- [Workflow](workflow/README.md)
- [Run](run/README.md)
- [Step](step/README.md)
- [Section](section/README.md)
- [Wait](wait/README.md)
- [Tool](tool/README.md)
- [Data context](data-context/README.md)
- [Operation](operation/README.md)
- [Adapter operation](adapter-operation/README.md)
- [Adapter](adapter/README.md)
- [Browser connection](browser-connection/README.md)
- [Master key](master-key/README.md)
- [Data key](data-key/README.md)
- [Instance](instance/README.md)

## Description

### Who acts, and with which rights

- [Account](account/README.md) — the identity of a person or of a program.
- [Caller](caller/README.md) — the account that sent a request, with the way that the request arrived.
- [Role](role/README.md) — a named list of permissions that an account holds.
- [Permission](permission/README.md) — the right to do one action, as a namespace and an action.

### The work

- [Workflow](workflow/README.md) — a named class that does one job as a sequence of steps.
- [Run](run/README.md) — one execution of a workflow, with its own ID, status and result.
- [Step](step/README.md) — a named, durable part of a run with a saved result.
- [Section](section/README.md) — a named part of a workflow that the console draws as one box.
- [Wait](wait/README.md) — a point where a run stops and asks a question.

### The road to data

- [Tool](tool/README.md) — a named, checked call that a workflow or a model makes to reach data.
- [Data context](data-context/README.md) — a class that turns adapters into named domain operations.
  - [File context](data-context/file-context/README.md) — a data context for files, with routes to storage adapters.
- [Operation](operation/README.md) — one named domain action of a data context.
- [Adapter operation](adapter-operation/README.md) — one named action that a database adapter lists, such as one SQL statement.

### The outside systems

- [Adapter](adapter/README.md) — a class that connects Zelkova to one outside system.
  - [Database adapter](adapter/database-adapter/README.md) — an adapter that runs only the named adapter operations that it lists.
    - [Browser adapter](adapter/database-adapter/browser-adapter/README.md) — a database adapter that runs scripts on a website with no API.
  - [Storage adapter](adapter/storage-adapter/README.md) — an adapter that reads and writes files under paths.
  - [Model adapter](adapter/model-adapter/README.md) — an adapter that sends the turns of the LLM provider to one model API.
  - [Chat service adapter](adapter/chat-service-adapter/README.md) — a separate service that connects one chat platform to Zelkova.
  - [Secret store](adapter/secret-store/README.md) — an adapter that reads the value of each secret from its reference.
- [Browser connection](browser-connection/README.md) — one login to a website that has no API, with its owner and session.

### Keys and processes

- [Master key](master-key/README.md) — the one key outside the database that wraps each data key.
- [Data key](data-key/README.md) — a key in the database that encrypts the sensitive values.
- [Instance](instance/README.md) — one running process of a Zelkova application.

## Conclusion

Start from the entry of the word that is not clear. Then follow its Related Work to the feature papers that use it.
