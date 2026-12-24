# 0013. Workflow nodes

- Issues: #922 (nodes), #924 (the prototype of named sections), #926 (`ctx.section`), #932 (the diagram of the workflow)
- Date: 2026-12-24
- Status: decided. The user chose named sections, not nodes. #926 adds them to the core and the console. #932 makes them the definition of the workflow diagram.

## Decision

**The sections in `run()` define the workflow, and Zelkova draws the workflow from them.**
Zelkova does not add nodes.

The user wants a diagram that the code defines, with no separate task to draw it. The
first version drew only the path of each run (#926), and then the latest run on the page of
the workflow (#928). The user refused that model: a workflow does not change between its
runs, and a run shows only its process. The user then chose to keep the definition in
`run()` with strict sections (#932).

- The page of a workflow shows the workflow: each section and each path, with no run.
- The page of a run shows the process: the path that it took, with the status.

The part "Named sections" states the design and the result of its prototype. The parts
after it are the earlier study of nodes (#922). They stay as the reason for the decision.

## Named sections

A developer gives a name to a part of `run()`. The rest of the code stays plain TypeScript:

```ts
const draft = await ctx.section('Draft report', () => this.llm.generate('draft-report', { ... }));
```

The prototype of #924 made this diagram from the log of one run. The run restarted two times:

```mermaid
flowchart TD
    start_([start])
    s1["Load sales<br/>completed"]:::completed
    s2["Supplier report<br/>completed"]:::completed
    s3["Draft report<br/>completed<br/>waited for: approval of send_invoice_reminder × 2"]:::completed
    s4["Approve<br/>completed<br/>waited for: approve"]:::completed
    s5["Save report<br/>completed"]:::completed
    end_([succeeded])
    start_ --> s1
    s1 --> s2
    s2 --> s3
    s3 --> s4
    s4 --> s5
    s5 --> end_
    classDef completed fill:#dcfce7,stroke:#16a34a,color:#14532d
```

### Evidence

| File | Content |
| --- | --- |
| `packages/core/src/runtime/sections.ts` | the sections of a run, from its saved steps |
| `packages/core/console/src/app/section-graph.ts` | the boxes and the arrows of the diagram |
| `packages/core/test/runtime/sections.test.ts` | the tests of a loop, a failure, a cancel, a timeout and the rights |
| `examples/monthly-sales-report/test/sections-postgres.test.ts` | the example on DBOS with a real PostgreSQL server, with two restarts |

The last test needs a server URL in `ZELKOVA_TEST_POSTGRES_URL`. Without it, the test skips.
It passed on PostgreSQL 16. The core replaces the prototype, so the repository no longer holds it.

### The two ports

| Part | Version 6 | Sections | Nodes |
| --- | --- | --- | --- |
| Decorator and types | 9 | 9 | 29 |
| Class | 32 | 42 | 40 |
| Total | 41 | 51 | 69 |

The example now uses sections in its version 7.

- The port gives the same results, tool calls and model calls as version 6.
- The names of the steps, the waits and the model calls do not change.
- The diagram shows each approval of an invoice reminder. The diagram of the nodes hides it.
- A section adds a function around its code. A value that a later section needs must be the
  return value of that function.

### How it works

- The core saves one engine step at the start of a section and one at its end:
  `$section:3:start` and `$section:3:end`. The number lets a section run again in a loop.
- Each step, wait and model call between the two marks belongs to the section. So a model
  call needs no prefix, and the developer cannot forget one.
- Zelkova does not save the value of a section. After a restart, its body runs again, and
  each finished step returns its saved result.
- The end mark states if the section failed. This is also true if `run()` catches the error.
- A run that stops in a section saves no end mark. The status of the run then gives the
  status of the section: `waiting`, `cancelled` or `failed`.
- Each section name gives one box. A section that runs again adds an arrow back to its box.
- The new column `run_waits.tool` holds the tool of an approval. The diagram thus names the
  tool while the approval is open, and after a decline.

### The diagram of the workflow (#932)

- At startup, the core parses the source of `run()` with `acorn` and follows its paths. It
  executes nothing. `packages/core/src/runtime/workflow-diagram.ts` holds the code.
- Each section must be directly in `run()` with a fixed name. If one is not, the instance
  does not start. So the diagram never misses a section that `run()` holds.
- The core cannot see a section in a helper function or an object that gets `ctx`.
  If `run()` has no section with that name, the run fails. The core does not find a helper
  that uses a name from `run()`.
- An arrow holds the code of its condition. A person who may start the workflow can read it.
- The reader does not calculate values. So the diagram can show a path that no run takes,
  for example when two conditions exclude each other. If the code changes a variable between
  two tests of it, the condition of an arrow can be wrong or absent. The arrow stays correct.
- An arrow to a `catch` starts at each section, call, property read and `throw` in the
  `try` block. The reader does not see a rarer error, such as one from a `finally` block
  after an early exit.

### Limits

- The view of a run shows only the path that the run took.
- Two sections cannot be open at the same time. So a section cannot hold a section, and two
  sections cannot run in parallel. The core refuses both.
- The diagram does not show work outside a section. A run with no section has no diagram.
- New sections add steps to a run. So a workflow that gets sections needs a new `version`.
- Each section costs two more saved steps.

### Rejected options

| Option | Reason |
| --- | --- |
| Read the log, as the prototype did | The log can drop entries, and it has its own retention time. |
| A new table for the sections | The saved steps of the engine hold the order already. |
| Mermaid in the console | It is a large library for one column of boxes. |
| A diagram that is possibly not complete | A reader cannot trust it. A refused section at startup is clear. |
| A declared flow next to `run()` | Two places define one workflow, and they can differ. |

### Rights

The starter and an administrator in a session see the sections and their waits. The user
decided that an approver also sees the names and the status of the sections. An approver
does not see the waits.

## Question (#922)

The console cannot show the logic of a workflow, because `run()` is free code. The
proposal is a node abstraction. A developer writes any logic in a node, and a workflow
is the connection of its nodes. The console then draws the graph that the core executes.

This record answers nine questions about that design. A prototype and a port of
`monthly-sales-report` give the evidence.

## Recommendation of the nodes study

The user did not follow this recommendation. The part "Decision" states the result.

**Continue, with nodes as an option next to `run()`.** Do not make nodes mandatory.

- The design works. The compiler finds each wrong connection that the trial made. The
  port gives the same results as the current workflow.
- The port reads worse than the plain code for this workflow. It has 69 lines, and the
  current version has 41. The part "The two versions" states the reasons.
- So the gain is the diagram, not the code. A developer must be able to refuse that
  trade for a short workflow.

The strongest argument against the design: the developer pays in each workflow, and the
diagram of a short workflow says little. The port gives five boxes. A person can read
41 lines of code as fast. The diagram also hides the approval of each invoice reminder,
because that wait is inside the node `draft`. If most workflows stay this short, stop.

## Evidence

All paths are in `examples/monthly-sales-report/test/`.

| File | Content |
| --- | --- |
| `support/nodes/nodes.ts` | the prototype: the flow type, the checks, the runner and the Mermaid function |
| `support/nodes/monthly-sales-report.nodes.ts` | the port |
| `support/nodes/data-options.ts` | the three data options, with each expected `tsc` error |
| `workflow-nodes.test.ts` | the tests of the checks, the loop, the port and the restart |

The prototype uses only the public API of `@zelkovajs/core`. The tests run on the
in-memory engine. No test runs the prototype on DBOS.

The diagram comes from the flow object, and a test compares the two:

```mermaid
flowchart TD
    start_([start]) --> loadSales
    loadSales -->|withSupplier| supplierReport
    loadSales -->|salesOnly| draft
    supplierReport --> draft
    draft --> approve
    approve -->|approved| save
    approve -->|rejected| end_([end])
    save --> end_([end])
```

## The answers

### 1. Declaration

Each node is a public method of the workflow class. The `flow` object in the decorator
connects the nodes:

```ts
flow: {
  start: 'loadSales',
  loadSales: { withSupplier: 'supplierReport', salesOnly: 'draft' },
  supplierReport: 'draft',
  draft: 'approve',
  approve: { approved: 'save', rejected: 'end' },
  save: 'end',
},
```

The class keeps its constructor, so dependency injection does not change. The decorator
records the flow, so the core reads it without a run and without an instance.

The decorator needs the class as a type argument:
`@NodeWorkflow<MonthlySalesReportNodes, typeof ReportInput, MonthlySalesReportResult>`.
TypeScript cannot infer the class from the place of a decorator. Without the argument,
each flow is a compile error, so a developer cannot forget it silently.

Each public method except `run` is a node. A helper must be `private` or a function.

| Rejected option | Reason |
| --- | --- |
| A parser of `run()` | It guesses the structure. The diagram and the run can disagree. |
| A class for each node | It adds a constructor and a registration for each node, and it gives no more type safety. |
| A builder such as `.node().then()` | The nodes are then functions outside the class, so they do not get the injected fields. |
| Named sections in `run()`, such as `ctx.section('draft', fn)` | It keeps the plain code and shows the path of a run. It gives no diagram before a run. |

The last option is the cheapest one. It is the correct choice if a view of each run is
sufficient.

### 2. Data

The data travels on the edge. A node takes the data as its first parameter and returns
the data for the next node. The data on the edge to `end` is the result of the run.
`ctx.input` gives each node the input of the run.

| Option | Type of the data | A node that the run skipped |
| --- | --- | --- |
| Data on the edge (the choice) | The compiler checks each edge. | The other edge must give a value, such as `supplier: null`. |
| A read by reference, `ctx.output('load')` | The type must always include `undefined`. | The node reads `undefined`. The compiler cannot tell this case from a node that always runs. |
| One shared state object | Each field is optional. | The field is `undefined`, with the same problem. |

`tsc` 6.0.3 gives these errors for the file `data-options.ts` without its
`@ts-expect-error` lines:

- By reference, a node that always runs before: `TS2532: Object is possibly
  'undefined'`. This is a false alarm, and the developer writes `!`. The same `!` then
  hides a real skipped node.
- By reference, two nodes of a loop: `TS7023: 'first' implicitly has return type 'any'`.
  The type of `output` also fails, with `TS2577`.
- Shared state, a field that is always set: `TS18048: 'state.rows' is possibly
  'undefined'`. This is the same false alarm.
- On the edge, the skipped node: `TS18047: 'report' is possibly 'null'`. This alarm is
  correct.

The choice has two costs. A node must pass on data that it does not use: `supplierReport`
takes `rows` only to return it. An optional field also weakens the check. With
`supplier?: SupplierReport`, a node that forgets the field compiles. So use `null`, not
an optional field.

The container makes one instance of a workflow class for all runs. So a node must not
keep data in `this`: a different run would read it. Methods invite that mistake more
than one `run()` does. No check finds it.

### 3. Exits

A node with several exits returns `exit('approved', data)`. A node with one exit
returns its data. The flow gives each exit a target. The compiler reads the exit names
and the data types from the return type of the method.

| Mistake in the flow | Error of `tsc` |
| --- | --- |
| An unknown node | `TS2322: Type '"suplier"' is not assignable to type '"supplier"'` |
| A wrong exit name | `TS2561: ... 'withSuplier' does not exist in type ... Did you mean to write 'withSupplier'?` |
| An exit with no target | `TS2741: Property 'salesOnly' is missing in type ...` |
| A target that does not take the data | `TS2322: Type '"draft"' is not assignable to type '"supplier"'` |
| A node that the flow does not have | `TS2322: Type '{ ... }' is not assignable to type 'EdgeFlow'` |

The fourth error does not name the absent field. The compiler does not find two
exits with the same data type that point at the wrong nodes.

### 4. Loops

The core puts the name of the node run before each name. The first run of the node
`draft` gives `draft/write`, and the second run gives `draft.2/write`. A method name
holds no dot, so the prefix of a second run never equals a different node name.

The same prefix goes on a wait name and on the name of a model call. The idempotency key
holds the step name, so each node run gets its own key. An action tool in a loop thus
acts again in each round. That is correct for a new draft, and the developer must know it.

The prefix also changes the names of a workflow with no loop. The step `load-sales`
becomes `loadSales/load-sales`, and an API client sees the wait `approve/approve`.

### 5. Replay

After a restart, the core runs each node body again from the start of the flow. Each
finished step returns its saved result, as today.

The core saves one more step at the end of each node run: the exit and its data. A replay
then takes the same edge with the same data. A test shows this for a node that returns a
different exit at its second execution.

This step does not make a node body free of the replay rule. DBOS matches the saved
steps by order and name. If a body calls different steps at a replay, DBOS throws
`DBOSUnexpectedStepError`, as today.

The step has a cost. The data on an edge must be JSON and must fit in
`runtime.maxStepResultBytes`. The engine also saves the same rows several times: once
for the step and once for each edge.

| Rejected option | Reason |
| --- | --- |
| Save nothing for a node | A stable body gives the same path. But a node with no step leaves no trace for the console. |
| Skip the body of a finished node | DBOS counts each step in order, so the core cannot leave out the steps of a body. |

### 6. Checks at startup

The core refuses these flows:

- a flow with no start;
- a node with no method;
- a target that is not a node, also for one exit;
- a node that nothing reaches;
- a node with no path to the end, such as a closed loop;
- a node with the name `end`.

The core cannot know the exits that a method returns, because only the type states them.
The compiler checks that part. If code hides the type, the run fails with
`non_retryable` at the unknown exit. The core also cannot see a method that the flow does
not name. The compiler reports it.

A loop with a path to the end can still run for a long time. The run timeout stops it,
because each node run ends with a step.

### 7. Run view

The name before the first `/` gives the node run. This rule covers a step, a wait and a
model call. The provider names its steps `<call>/turn-1` and `<call>/tool-1-1` after the
call name. So the port gives `draft/draft-report/turn-1`. The approval of a tool call has
the name `draft/draft-report/tool-1-1/approval`, so it maps to `draft` too.

The last saved exit gives the current node, so the core needs no record of a node start.

The public API is not sufficient for four parts. The core must change them:

- **Model calls.** `LlmClient` does not know the node, so the port must write
  `ctx.scoped('draft-report')`. If a developer forgets it, the call has no node. The core
  must keep the node in its run frame and add the prefix itself.
- **The saved exit.** The prototype saves it as the user step `draft/$exit`, so it is in
  the list of steps. The core must hide it and give the list of node runs in the API.
- **Waits.** `RunView.wait` gives only the open wait. The API gives no finished wait. A
  re-login wait has the name `relogin:<connection>:<n>`, with no node. The core must save
  the node with each wait.
- **Rights.** Only the starter and an administrator read the steps. The approver of the
  report does not see the path of the run. The implementation must decide if the approver
  sees the node runs.

One more gap is small: `@zelkovajs/core` does not export the type `WaitOptions`.

### 8. Versions and migration

A flow change changes the steps of a run. So it needs a new `version`, as a change of
the steps does today. `zelkova migrate` then cancels each unfinished run of the old
version with the reason `upgrade`. The behaviour of today does not change.

A finished run stays for 30 days by default. The console must draw it on the flow of its
own version, and the new code no longer has that flow. So the core must save the flow of
each `workflow@version`. With that record, the core can also refuse a changed flow under
an old version number.

`run()` stays, with no end date. The console draws a workflow with `run()` as one box.
A move of a workflow to nodes changes its step names, so it needs a new version.

| Rejected option | Reason |
| --- | --- |
| Remove `run()` in a later version | Each workflow of a user must then change. The small workflows of the examples have one step or one wait, and a flow only adds lines. |
| Run an old version on the new flow | The saved steps do not match the new nodes. |

### 9. Limits

The first version leaves these parts out:

- parallel nodes, and a node that waits for several nodes;
- a flow in a flow, and a node that two workflows share;
- a retry rule or a timeout for a node. A step keeps its own;
- an error exit. A failed step fails the run. A node can catch the error and return an
  exit;
- a flow that changes at run time;
- a label or a description for a node. The diagram shows the method names.

## The two versions

The counts leave out blank lines and comment lines. They cover the part between the
`#region workflow` marks of each file.

| Part | Current | Port |
| --- | --- | --- |
| Decorator | 9 | 17 |
| Types of the data on the edges | 0 | 12 |
| Class | 32 | 40 |
| Total | 41 | 69 |

The type safety is almost equal. Plain code gives the narrow types with no extra types.
The port gives the same safety, but only because the developer declares what each node
takes. Both versions need `as` for the result of a tool call.

What is harder to read in the port:

- The order of the work is in the flow, and the work is in the methods. A reader goes
  from one to the other.
- One `if` becomes an exit name, a flow entry and a field with `null`. The node
  `loadSales` now decides if the supplier report runs, and its name does not say so.
- `month` goes through each node. In plain code it is one variable.

What is easier to read in the port:

- The flow states all paths and all ends in eight lines.
- Each method is short, and its parameter states what it needs.
- A test can call one node with plain data.

The nodes do not unify the level of description by themselves. A workflow with one node
that does all the work is a correct flow. The core cannot find it. A guide and a review
must set the level.

## The answers of the user

1. Nodes or a different design? Named sections. The part "Decision" states the reason.
2. Does `run()` stay with no end date? Yes. Sections are a part of `run()`.
3. Is a diagram before a run necessary? No. The path of each run is sufficient.
4. Can the approver see the parts of a run? Yes, the names and the status. The part
   "Rights" states the rule.
