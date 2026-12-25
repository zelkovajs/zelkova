---
title: Section
sources:
  - packages/core/src/runtime/sections.ts
  - packages/core/src/runtime/workflow-diagram.ts
  - packages/core/src/runtime/execution.ts
  - docs/decisions/0013-workflow-nodes.md
---

# Section

```mermaid
flowchart LR
    subgraph load["Section: Load sales"]
        s1["step: month"] --> s2["step: load-sales"]
    end
    subgraph draft["Section: Draft report"]
        m["model call"] --> w["wait: approval of a tool"]
    end
    load --> draft
```

## Abstract

A section is a named part of a workflow. The sections in `run()` define the diagram of the workflow, and a run shows its process with them.

## Introduction

A step is the unit of durability, and its name helps a developer. A person who reads a workflow needs larger parts with clear names. The workflow code gives these names, so the diagram needs no separate work.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Step](../step/README.md) — a related term.
- [Wait](../wait/README.md) — a related term.
- [Run](../run/README.md) — a related term.

The feature papers that use the term:

- [Console](../../features/console/README.md)
- [Web server](../../features/web-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### Properties

- **Place.** Directly in `run()`. The startup refuses each other section that it finds.
- **Name.** A fixed text of one line with 1 to 100 characters. A name can come again in the run, for example in a loop.
- **Content.** Steps, waits and model calls. Only one section is open at a time.
- **Status in a run.** Running, waiting, completed, failed or cancelled.
- **No result.** The engine does not save the value of a section.

### Terms that are easy to confuse

A [step](../step/README.md) saves its result, and a replay does not run it again. A section saves only its start and its end, and a replay runs its code again.

## Conclusion

A section gives a reader one clear name for several steps, and it does not change how the run executes.
