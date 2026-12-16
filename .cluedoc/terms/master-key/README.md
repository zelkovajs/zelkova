---
title: Master key
sources:
  - packages/core/src/store/
  - packages/key-gcp-kms/
---

# Master key

| | Master key | Data key |
| --- | --- | --- |
| Encrypts | the data keys | the sensitive values in the database |
| Lives | outside the database: an environment value or a key service | in the database, wrapped by the master key |
| Count | one at a time | one active key, and the old keys for reads |
| Changed by | the command `zelkova keys rewrap` | a new data key every 30 days by default |

## Abstract

The master key is the one key outside the database that wraps and unwraps each data key.

## Introduction

A copy of the database or of a backup must not show the sensitive values. So the master key never enters the database. A key provider holds it: the `env` provider for development, or the `gcp-kms` provider for Google Cloud KMS.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Data key](../data-key/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Application and command line](../../features/application/README.md)
- [Console](../../features/console/README.md)
- [System store](../../features/system-store/README.md)
- [Database secret store](../../features/system-store/database-secret-store/README.md)
- [Testing module](../../features/testing-module/README.md)

## Description

### Properties

- At startup, the system store unwraps the data keys with the master key into memory.
- An instance refuses a test master key in production.
- After the loss of the master key, nobody can read the values of its data keys. The command `zelkova keys reset` lets the instances start again, without those values.

## Conclusion

The master key protects the data keys, and the data keys protect the data.
