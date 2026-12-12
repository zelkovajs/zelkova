# Zelkova: an AI agent workflow framework

Nov 25, 2026 · @Keunwoo

## Abstract

Zelkova structures AI agent systems the way web frameworks structure web applications: a small core, and adapters to everything outside it. The core takes in requests, runs named workflows, and governs every access to data. Around it sit five external entities — users, data sources, storage, model providers, and a key store — each reached through its own adapter layer, so an organization can bring many channels, databases, file systems, and models without changing the core. Runs are asynchronous: the router returns a run ID at once, and callers poll for the result.

The name comes from the zelkova (느티나무), the tree at the centre of a Korean village where people gather. In Zelkova, every request gathers at the router before it goes out to its workflow.

## Motivation

Web frameworks are a good starting point because they already solve request intake, dispatch, and separation of logic from data. Teams know the patterns, and the patterns hold up in production.

Agent workloads break two of the web's assumptions:

- **Runs are long and stateful.** A web request finishes in milliseconds; an agent run can take minutes, call many tools, and need to report progress along the way.
- **Callers are not only people.** Agents call the backend as tools over MCP, and some work has no caller at all because it runs on a schedule.

The framework keeps the web's layering and adds what these two differences require.

One web rule carries over unchanged: the server is the only part with authority, and it mediates all access to data. In Zelkova, that is how workflows and models reach data: only through declared tools, behind access management.

## Architecture overview

Zelkova is a core surrounded by five external entities: users, data sources, storage, model providers, and a key store. Each entity is reached through its own adapter layer, so the core never knows which channel, database, file system, model, or key service sits on the other side. This is the ports-and-adapters (hexagonal) pattern: the core defines what it needs, and adapters translate each outside system to it. Users start requests and flow inward; data sources, storage, model providers, and the key store only answer requests from the core.

![A small core, with an adapter layer to each outside entity](docs/whitepaper/overview.svg)

Shaded boxes are outside Zelkova. Web apps and MCP clients reach the core directly; every other channel, database, file system, model, and key service goes through an adapter.

From milestone 7, the browser module also reaches websites that have no API. Such a website is a data source. The browser module reaches it through a browser adapter and the browser worker. Dotted boxes come in milestone 7.

**The key store.** Everything sensitive that Zelkova keeps — connection credentials, model API keys, run inputs and results, and the data in logs — is encrypted in the system store with data keys, and the data keys are encrypted with one master key. The key store holds that master key and never hands it out: the system store sends it data keys to wrap and unwrap, at startup and when keys rotate. Keeping it apart from the database is what makes the encryption worth having. A copy of the database, or one of its backups, reveals nothing without the key store, and whoever controls the key store can shut every copy out at once. A cloud key service such as AWS KMS or Google Cloud KMS, or a Vault server, fills the role; Deployment describes who runs it.

One deployment serves one organization. Zelkova is multi-user but single-tenant: accounts, connection credentials, the system store, the master key, and logs all belong to that organization, and they run on infrastructure dedicated to it, whether the organization runs it or an operator runs it on the organization's behalf, as Deployment describes. Serving several organizations means running several deployments.

## The core

The core is everything Zelkova owns and runs. Users reach it through intake, and it reaches each outside system through the outbound group. The system store keeps the state of the core, and the key store holds its master key.

The core has four groups of modules:

| Group | Modules | Job |
| --- | --- | --- |
| Intake | Web server, MCP server, chat session manager, scheduled tasks, login view | Turns each call, message and schedule into a request for the router |
| Runtime | Router, workflows, tools | Decides what to do. It holds no credential |
| Governance | Identity, access management, logger, system store | One gate for each path out of the core: data calls, model calls and browser operations |
| Outbound | Data contexts, database module, storage module, browser module, LLM provider | Reaches outside with a credential |

![The core in four groups: intake, runtime, governance and outbound](docs/whitepaper/core.svg)

Work flows down through the groups in the order of the table. A module can also call a module in a lower group directly. For example, the web server calls identity to create accounts and to link channel accounts, and the chat session manager calls the LLM provider. The diagram draws only the paths that the order does not show. The router, the chat session manager, the scheduler and the workflows also keep their own state in the system store. The diagram does not draw these writes.

**One gate for each path out.** The runtime decides what to do, but it holds no credential. The system store keeps each credential, and each outbound module asks access management before it calls outside. A data context asks before each operation, the LLM provider asks before each model turn, and the browser module asks before each browser operation. This check does not replace the check of the router. The router checks who may start a workflow, and access management checks each call that the run makes.

Three paths out of the core do not go through the outbound group. The system store reaches the key store itself, only to wrap and unwrap data keys. If the configuration names an OTLP endpoint, each instance sends its metrics there. From milestone 7, the login view reaches the browser worker to show the screen of a browser. Only the owner of the browser connection and administrators can open the login view.

### Intake

Intake turns everything that starts work into one kind of request for the router: a call to the web server or MCP server, a conversation, or a schedule coming due. The two entry points are described under Users.

From milestone 7, intake also holds the login view. In the login view, a person logs in to a website for the browser module. Browser module describes it.

#### Chat session manager

The chat session manager turns a conversation into a deterministic request — a workflow and its input — and hands it to the router like any other caller. Only conversational clients use it: messaging apps such as Slack and Discord, or a chat interface in a web app. They post messages to its endpoint on the web server; clients that already name a workflow skip it.

It owns everything conversational:

- picking a workflow from free text, through the LLM provider
- asking clarifying questions, collecting the workflow's required inputs, and asking the user to confirm the chosen workflow and inputs before starting it
- keeping each thread's state in the system store, keyed by channel, thread, and user
- a limit on clarifying turns and a timeout, after which it lists the workflows the user may run instead of guessing

The confirmation step also limits prompt injection through chat. The manager has no tools and acts as the user's own account, so injected text can at most propose a workflow the user may already run, and the user sees it before it starts.

A session's conversation ends when its workflow starts. The manager then keeps only the link between the thread and the run, so it can relay questions and the result; it keeps no memory of the conversation.

When a running workflow pauses to wait for input, such as an approval, the manager posts the question to the thread and passes the answer back. The pause itself is a run status, so a web client can answer through the API without a chat.

#### Scheduled tasks

The scheduled tasks module is an internal trigger: it starts workflows through the router, never directly. It sends the same internal request as the entry points, with `trigger: schedule` and the schedule's assigned account as the caller, so permissions, logging, and run IDs apply to scheduled runs without a separate code path.

Design rules for the module:

- **Schedules are records.** Each schedule lives in the system store: workflow name, input, a cron expression or one-off time, and an enabled flag. Administrators create, edit, pause, and reassign schedules through the web API, and each schedule runs as the account the administrator assigns to it.
- **Fire, don't run.** When a schedule comes due, the scheduler submits a request and records the returned run ID. It never waits on the workflow, so one slow run cannot delay other schedules.
- **Missed and overlapping runs.** Each schedule carries a policy for runs missed during downtime (skip or catch up) and for a run still in progress when the next is due (skip, queue, or run in parallel).
- **Idempotency.** Each firing has a key such as `schedule_id + due_time`, so multiple backend instances cannot trigger the same run twice.

### Runtime

The runtime decides what to do. The router dispatches each request to a workflow, and the workflow calls tools and models. The runtime holds no credential, so each call out of the core goes through governance to the outbound group.

The runtime also runs the tool loop of a model. It sends each model turn to the LLM provider. For each tool call that the model asks for, it checks the call and runs it. If the tool needs an approval, the run first waits for a person.

#### Router

The router decides which workflow handles each internal request. It is the single point every request passes through, whether it came from the web server, the MCP server, the chat session manager, or the scheduler.

That makes it the natural home for cross-cutting concerns: authentication and permissions, rate limits, assigning a run ID, and logging. These are enforced once, for every trigger.

Routing is fully deterministic. Every request names its workflow — through the API path, the MCP tool name, or the schedule — and the same request always reaches the same workflow. Free-form messages never reach the router; the chat session manager turns them into explicit requests first. This keeps the router's security checks predictable and testable, and keeps model calls off the main path.

Runs are asynchronous. The router does not wait for a workflow to finish: it records a new run as queued and returns the run ID to the caller at once. Callers follow a run by polling its ID, which is simpler to build and operate than streaming events.

**Execution.** Zelkova runs workflows itself, inside the same process that serves requests; there are no separate worker services or outside runners. Every Zelkova instance both answers requests and executes runs:

- **Queue.** The engine underneath is DBOS Transact, an open-source library that keeps queued runs and every step's result in the system store's PostgreSQL database. It hands each queued run to one instance, so a run is not started twice.
- **Recovery.** Every instance records a heartbeat in the system store. If an instance stops, the others notice its heartbeat has gone stale, and one of them asks DBOS to recover that instance's runs. Each run then resumes on a live instance from its saved steps.
- **Limits.** Each instance runs a configured number of runs at once, so long runs cannot starve request handling. A workflow can also cap its own concurrency, for example `concurrency: 1` for a payroll workflow.

#### Workflows

A workflow is a self-contained unit of work that the router knows by name and input schema. The backend hosts many of them side by side.

Each workflow owns its own steps, which can mix LLM calls, tool calls, and plain code. Workflows do not parse protocols or check permissions; the layers above have already done that.

Because each workflow has a name and an input schema, it maps cleanly onto an MCP tool. Exposing every workflow as its own tool gives MCP callers deterministic routing for free.

#### Tools

Tools are declared the way a web framework declares routes. Each tool has a name, an input schema, and the permissions it requires. Workflows call tools only through these declarations, and every call is logged against its run.

This carries over the web's rule that the server mediates all data access: workflow code and models alike reach data only through declared tools. Workflows never call data contexts directly; tools call contexts, and every tool is listed in the registry file, so the registry is the complete list of what the runtime can do to data.

**Effects and approval.** Access management limits what a run's account can touch, but prompt injection works inside those limits: text in organization data, such as an email or a CRM note, can instruct a model to call a tool the run is allowed to use. Tools therefore declare their effect:

- **Read tools** only return data. A model may call them freely.
- **Action tools** change something or send data outside Zelkova, such as sending an invoice, writing a file, or sending an email. When an action tool is offered to a model, every call the model makes to it pauses the run for a person's approval, under the usual rules on who may answer a wait. The approval must come from a person, through the console, a web app, or a chat channel, never through an MCP client or another OAuth client, because those are often models that could approve their own calls. If the person declines, the model receives the refusal as the tool's result and continues.

Workflow code that calls an action tool directly needs no approval, because that code is deterministic and reviewed. A workflow can exempt a tool from approval with `autoApprove`; every exemption is listed in the log at startup. Approval applies to the tool call rather than to the data that reached the model, because Zelkova cannot reliably track which untrusted text influenced a model.

### Governance

Governance is one gate for each path out of the core. Identity says who a request is for, access management decides what it may touch, and the logger records what happened. The system store keeps the state of Zelkova, with the credentials and the sessions that the outbound modules use after a check.

#### Identity

Zelkova owns its users' identities. Each person has one Zelkova account in the system store, and every run is attributed to an account — whichever channel the request came through.

The identity module holds:

- **Accounts** — one per person, plus service accounts that administrators create for scheduled work: email, display name, status (invited, active, or suspended; accounts are never deleted, because runs and logs refer to them), and roles. Roles grant permissions such as `crm:read`, which access management enforces.
- **Linked identities** — the person's accounts elsewhere: a Slack user, a Discord user, a corporate sign-in. Each link records the provider, the external ID, and when and how it was verified.
- **Client grants** — permissions given to MCP clients such as Claude, which act on an account's behalf through OAuth tokens.

It also holds the registration of each chat service adapter. An administrator registers an adapter, such as the Slack adapter, and issues it a credential. Only registered adapters may send requests for platform users. An administrator can revoke a registration at any time.

**Sign-in.** Zelkova manages sign-in itself. Administrators create or invite accounts (in v0 Zelkova sends no email, so an invitation is a link the administrator passes on, and a new invitation also resets a forgotten password), and credentials — passwords, passkeys, multi-factor settings, and sessions — are stored by Zelkova, not in an outside directory. Zelkova may also offer sign-in through other OAuth providers, but it keeps the resulting identity and session itself. It is also the OAuth authorization server that issues tokens to MCP clients. The implementation can build on an open-source identity library such as Better Auth instead of writing these protocols from scratch.

**Linking a channel account.** A link is created only after the person proves they own both accounts:

1. **From Zelkova.** Alice signs in to Zelkova and chooses "Connect Slack". Signing in to Slack proves she owns that Slack account, and the link is saved.
2. **From the channel.** Alice messages the Slack bot before her accounts are linked. The chat session manager runs no workflow and replies with a one-time link. She opens it, signs in to Zelkova, and is shown a six-digit code, which she sends to the bot from the same Slack account; then the link is saved. The code stops a forwarded link from attaching someone else's Slack account to the account of whoever opened it.
3. **By policy.** An administrator may allow automatic links by verified email for a workspace the organization owns, such as its own Slack workspace.

**MCP clients.** A client such as Claude reaches Zelkova through the MCP server, which is protected by OAuth. When Alice adds Zelkova to Claude, she signs in to Zelkova and approves the client; Claude then holds a token tied to her account. The token never grants more than her own permissions and can be limited to fewer, for example read-only.

**Roles.** Nobody creates roles or changes what a role grants at runtime; administrators only assign existing roles to accounts. There are two kinds:

| Kind | Defined by | Examples | Grants |
| --- | --- | --- | --- |
| System roles | Zelkova, fixed | `owner`, `admin`, `member` | Zelkova's own functions: managing accounts, schedules, adapter registrations, and allowed models, and cancelling any run |
| Application roles | Developers, in code | `sales-analyst`, `report-approver` | Permissions declared by the organization's workflows, tools, and data contexts |

The two mappings live in different places:

- **Role to permissions** is declared in code, in one roles file, so every change is reviewed and kept in version history. At startup, Zelkova checks that every permission a role grants is declared by some workflow, tool, or context, and that every declared permission is granted by at least one role. It refuses to start if either check fails.
- **Account to roles** is runtime data in the system store, managed by the identity module. Administrators assign and remove roles through the web API, service accounts included, and every change is logged with the administrator who made it.

To check an operation, access management asks identity for the account's roles and expands them into permissions using the roles file. A client grant, such as Claude's token, can only narrow that set. If a deploy removes a role that is still assigned to accounts, Zelkova logs a warning and ignores those assignments rather than refusing to start, so a deploy never locks everyone out.

**Revocation.** Unlinking a channel, revoking a client grant, or suspending an account takes effect on the next request. Suspending an account also cancels its unfinished runs and pauses the schedules that run as it. Runs already in progress recompute permissions from current roles each time they resume, so a revoked role also limits them. Every run records both the account and the channel or client it came through.

#### Access management

An access management module is the only path to the database and storage. Tools never connect to the data stores directly; every read and write goes through this module.

It checks each operation against the permissions of the run's caller and rejects anything outside them. This keeps the safeguard in one place, so a faulty workflow or a misbehaving agent cannot reach data its caller is not allowed to see.

Access management also checks each model turn of the LLM provider, as Model providers describes. From milestone 7, it also checks each browser operation against the permission of its browser connection.

With many adapters behind it, access management also holds each adapter's connection credential: the one sign-in that adapter uses to reach its system, in whatever form the system needs — a database user, an API key, a Google service account key, or a NAS login. Connection credentials are stored by access management, never in code, and are not tied to a person. Zelkova's own permissions are therefore the only per-user check; reaching a source with each user's own access there is future work.

From milestone 7, a secret store holds each connection credential. The default store keeps it in the Zelkova database, encrypted. With a store outside Zelkova, such as 1Password, Zelkova holds only a reference to it. Access management reads the value through the store, and keeps it in memory.

#### Logger

A logger module records what happens in each run: routing decisions, workflow steps, tool calls, and model calls. The router, workflows, and tools all log through it, and it writes every entry to the system store, keyed by run ID. Writing is never checked against the caller's permissions, so even a refused attempt is recorded. Reading always is, through access management: a run's logs are visible only to the account that started it and to administrators, and other logs only to administrators. Run logs follow the run's retention period; administrative changes, such as role assignments, are kept for one year. An administrative change and its log entry are written in the same transaction, so no change goes unrecorded; every other entry is written in the background, so logging never slows a run, and a crash can lose the last second of entries.

#### System store

Zelkova's own state — runs, logs, schedules, and identities — lives in a system store that Zelkova controls. It never sits behind an organization's adapter, so a slow or unavailable customer database cannot stop runs from being recorded or logged. Saved step results and logs can contain organization data, so the system store governs them like that data, as described under Runs.

### Outbound

The outbound group reaches the systems outside Zelkova, each with its credential. Data contexts reach organization data through the database module and the storage module. From milestone 7, they also reach websites through the browser module. The LLM provider reaches the model providers. Data sources, Storage and Model providers describe these modules.

#### Data contexts

A data context gives tools one domain-shaped view of data that an organization keeps in several systems. A `crm` context, for example, can combine customer records in a database with contracts split between Google Drive and an older NAS. Tools call contexts, contexts call adapters, and adapters reach the systems.

- **Domain operations.** A context exposes operations such as `customerByEmail` or `contractsFor`, not tables or folders. When data moves between systems, only the context changes.
- **Records and files together.** One context can draw on database and storage adapters at once.
- **Merging and writes.** A context decides how reads across sources combine — union, deduplication, or which source wins. Each write goes to one designated source.
- **Partial failure.** Each operation declares what happens when one of its sources is unavailable: fail, or return partial results marked as incomplete.
- **Access check.** Access management checks the context's domain permission, such as `crm:read` for the run's account before any adapter is called. Adapters then connect with their connection credential, so the source sees Zelkova, not the individual user.
- **Row-level rules.** Permissions apply to whole operations. Finer rules, such as a sales representative seeing only their own customers, are written in the context operation itself, which filters by the run's account; the framework provides that account to every operation.

#### LLM provider

Every model call in Zelkova goes through one central LLM provider module. The chat session manager calls it to interpret conversations, and workflows call it for their LLM steps. The LLM provider sends one model turn at a time. The runtime runs the tool loop around the turns.

Centralizing model access gives one place to:

- choose and swap models and vendors
- hold API keys
- apply retries, timeouts, and rate limits
- record token usage and cost per run

The LLM provider is also the only path to model providers. Before each call it checks, through access management, that the run's account may use the requested model, and checks from its own records that the account is within its budget, as described under Model providers.

## Users

Users reach Zelkova through many channels — the built-in console, a web app, an MCP client such as an AI agent or IDE, or a messaging app such as Slack or Discord — but only two protocols enter the core.

![Every channel ends at one of two entry points](docs/whitepaper/users.svg)

The console, web apps, and MCP clients call the entry points directly; messaging apps go through an adapter, which calls the web server like any other client. Conversational clients send messages to the chat session manager instead of naming a workflow.

### Entry points

- **Web server** — HTTP/REST for apps and adapters.
- **MCP server** — workflows as tools for MCP clients; no administrative actions.

Each entry point converts what it receives into one internal request, for example `{workflow, input, caller, context}`. Nothing past this layer depends on which protocol or channel a request came from; the channel is kept only as a record on the run.

### Runs over MCP

An MCP tool call expects an answer, but a Zelkova run is asynchronous and may pause for an approval. Zelkova supports only the latest MCP protocol and relies on its Tasks extension for this, so a client can follow a run, answer its questions, and cancel it through the protocol itself.

**MCP Tasks.** The [MCP 2026-07-28 specification](https://modelcontextprotocol.io/specification/2026-07-28) defines long-running calls in the official Tasks extension, `io.modelcontextprotocol/tasks`. A workflow tool call returns a task, and Zelkova maps its run states onto task states:

| Zelkova run state | MCP task state |
| --- | --- |
| queued, running | working |
| waiting | input\_required |
| succeeded | completed |
| failed | failed |
| cancelled | cancelled |

- **Polling.** The client calls `tasks/get`; the final response carries the run's result.
- **Waits.** A paused run's question appears in the `tasks/get` response as a form, and the client answers with `tasks/update`. The `from` rule on who may answer applies to the account behind the client's token. Approvals of a model's action calls are the exception: they show the client a link to the console instead of a form, because only a person may give them.
- **Cancelling.** `tasks/cancel` cancels the run. As in MCP, the request is only acknowledged; the client confirms the outcome by polling.

**Quick runs.** The extension lets the server decide per call whether to create a task. Zelkova waits up to 10 seconds: if the run finishes in time, the tool call returns its result directly, and only longer runs become tasks.

**Required client support.** Clients must advertise the Tasks extension. A workflow tool call from a client that does not is refused with an error that names the requirement.

### Chat service adapters

A channel that speaks neither protocol reaches Zelkova through an adapter: a small service that sits between the channel and the web server. An adapter:

- receives the channel's events, by webhook or by the socket connection the platform requires
- handles platform rules, such as signature checks and quick acknowledgements
- passes the user's messages to the chat session manager through the web server's API, relays its questions, and posts the run's questions and result back to the channel and thread the request came from, collecting them from one outbox per adapter that it long-polls and acknowledges, so nothing is lost if it restarts

To Zelkova an adapter is an ordinary client. Adding a channel never changes the core, and an adapter can fail or be rate-limited without affecting the backend.

### End-user identity

Every request must carry the real end user, not just the channel. A chat service adapter authenticates with its own credential and passes the platform user's ID, such as a Slack user ID. The identity module maps that ID to a Zelkova account. Before any workflow runs, Zelkova asks a user with no linked account to link one. The section Identity describes the adapter registrations and the account links.

## Console

Zelkova ships with a built-in console: a web client for using and managing a deployment without writing code or calling the API by hand. Every account can sign in to it. The console sits outside the core. Like any web app, it is an inbound channel that reaches the core only through the web API and has no access of its own. Everything it does is checked and logged like any other request, and anything it does can also be scripted.

What each person sees follows their system role:

| Role | In the console |
| --- | --- |
| `owner` | Everything an administrator can do, plus appointing and removing administrators |
| `admin` | Manages people, roles, schedules, adapters, models, and secrets, and reads every run and log |
| `member` | Starts the workflows they may run, follows and answers their own runs, and manages their own linked accounts and client grants |

### Pages

The console has three groups of pages: pages every account uses, management pages for administrators, and owner settings. Members see only their own runs and logs; administrators see all of them.

| Page | Who | What it does |
| --- | --- | --- |
| Sign in | Everyone | Sign in with password or passkey, multi-factor, and approval of MCP clients such as Claude |
| Home | Everyone | Workflows the user may run, their recent runs, and questions waiting on them |
| Workflows | Everyone | Lists the workflows the user may run, with descriptions and versions, and starts a run from a form built from the workflow's input schema |
| Runs | Everyone | Lists runs, filtered by workflow, status, or account |
| Run detail | The run's starter, administrators | Status, each step and its result, the final result or error, any pending question with its answer form, cancellation, and the run's logs |
| Inbox | Everyone | Waiting runs the user may answer, such as approvals assigned by permission, and the re-login notices of the browser connections that the user owns (milestone 7) |
| My account | Everyone | Profile, sign-in methods, linked channel accounts, and client grants, each revocable |
| People | Administrators | Accounts and service accounts: invite, create, suspend, and assign roles |
| Roles | Administrators | Read-only view of the roles defined in code, their permissions, and who holds each |
| Schedules | Administrators | Create, edit, pause, and reassign schedules, with their missed-run and overlap policies |
| Chat services | Administrators | Chat service adapter registrations: add, rotate the credential, and revoke |
| Adapters | Administrators | Each data, storage, and model adapter with its connection status and the name of the secret it uses |
| Login view | The owner of a browser connection, administrators | Shows a worker browser on the website of the connection, so a person can log in and renew the session (milestone 7) |
| Secrets | Administrators | Every stored secret by name — connection credentials, model API keys, provider client secrets — with what uses it and when and by whom it was last changed. Create, replace, and delete secrets; values are write-only and never shown. Also shows which master key provider is in use. From milestone 7: the reference of each secret in the secret store, its last read and a reload; the page never sees a value |
| Data contexts | Administrators | Read-only view of contexts, their operations, required permissions, and model restrictions |
| Models | Administrators | Registered models and which are allowed, budgets per account, workflow, and run, and current usage and cost |
| Logs | Administrators | Search run, tool, and model-call logs by run, account, workflow, or time |
| System | Administrators | Read-only status: version, running instances, queue depth, and the last migration |
| Administrators | Owner | Appoint and remove administrators |

Workflows, tools, contexts, and roles are defined in code, so the console shows them but never edits them.

## Data sources

Organizations keep data in many places — several databases, a warehouse, internal APIs. Zelkova reaches all of them through one database module. From milestone 7, a browser module also reaches websites that have no API.

![Workflows ask a context; adapters reach the systems](docs/whitepaper/data-sources.svg)

The adapters shown are examples; each declares the operations it supports.

### Database module

The database module is a registry of database adapters, each configured for one system and given a name, such as `crm-db` or `warehouse`. Data contexts call adapters by name.

Each source is backed by an adapter that declares the named operations it supports, such as salesByMonth or customerByEmail, with typed inputs and outputs. The module is not a universal query language: a SQL warehouse and a REST API expose different operations, and the adapter says which.

### Browser module

Some services have no API, such as a supplier portal or an old internal web app. Zelkova automates them through a real browser. A person logs in once, and Zelkova keeps the session for later runs. When the session expires, Zelkova asks that person to log in again. Milestone 7 adds this module, after v0.

The browser module is a module of its own in the outbound group, beside the database module and the storage module. Like the database module, it is a registry of named adapters, and data contexts call its adapters by name.

- **Browser adapter.** A browser adapter is the data adapter for one website, in the package `@zelkovajs/adapter-browser`. It declares each operation as a deterministic Playwright script. No model drives the browser.
- **Browser worker.** The browsers run in a browser worker: a separate, long-lived container on the official Playwright image, with Playwright `run-server`. The core connects to it over WebSocket with `chromium.connect`. The core image stays small, and a browser crash does not stop the instance.
- **Browser connection.** A browser connection is the record of one website login. The code declares its name, its adapter and its allowed origins. The record holds the owner account, the status, the last check time, the check setting and the session. The status is `needs-login`, `active` or `expired`.
- **Session.** The session is the Playwright `storageState` of the connection: its cookies, its localStorage and, as an option, its IndexedDB. Zelkova writes each new session itself, so the read-only secret store cannot hold it. Zelkova keeps it in its own database, encrypted with a data key under the master key.
- **Session check.** Each browser adapter declares an `isLoggedIn(page)` function. The function is cheap and opens one page.

**One session for each connection.** The organization owns each browser connection, and the connection has one shared session. The owner account gets the re-login notices. A permission, such as `connections:supplier-portal`, decides whose runs can use the connection. A session for each person is future work.

**How a person logs in.** The owner gives the first session, and each new one, in one of two ways:

- **CLI login.** `zelkova-browser login <connection>` opens a headed browser on the person's own computer. After the login, the command sends the session to Zelkova. Like `zelkova-http login` of the HTTP API adapter, it runs on the person's own computer. The CLI login ships first.
- **Login view.** The login view is a console page. It streams the screen of a worker browser to the owner, and it sends clicks and keys back. The core relays the stream with the CDP method `Page.startScreencast`, so the login view works only with Chromium. The person logs in there, with 2FA and a CAPTCHA if the site asks for them. When the session check passes, Zelkova saves the session.

**A run through a browser operation.** A workflow calls a tool, and the tool calls a data context. Access management checks the permission of the caller on the connection. The browser adapter then opens a new browser context on the worker and loads the session into it. It runs the session check and then the operation script. After the script, it saves the refreshed session and closes the browser context.

Each operation runs in a durable step, so it runs at least once. If a tool calls a write operation that is unsafe to repeat, the tool declares `repeatSafe: false`. A retry then fails the run, as Runs describes. The adapter writes the session back with a version check (compare-and-set), so refreshed cookies persist and a parallel write does not overwrite them.

**Re-login wait.** If the session check fails during a run, the adapter fails with `source_unavailable` and the reason `credential_rejected`. The run does not fail. It waits for a person, like `ctx.waitForInput`. The owner gets the question "Log in to <connection> again" with a link to the login view. The owner can answer it, even if a different account started the run. A successful login answers the question, and the step runs again. Two cases fail the run instead. A step that started a tool with `repeatSafe: false` does not wait, and one step waits at most three times.

**Check before a run.** The check setting of a connection, such as each morning, makes the scheduler run the session check. The setting is part of the connection record, not code, because schedules are records. If the check fails, the status changes to `expired` and the owner gets a re-login notice. The owner can then log in before the next run needs the session.

**Re-login notice.** The notice goes to the console Inbox of the owner. It also goes to the linked chat account of the owner, such as Slack, through the outbox. Zelkova sends no email.

**Safety rules.**

- Each browser context can open only the allowed origins of its connection. The adapter blocks each request to a different origin.
- Each run gets its own browser context. Runs never share live browser state.
- Each connection has a limit of live browser contexts across all instances, 1 by default, because many sites end the other sessions of one account. Extra runs wait in a queue.
- Only the owner of the connection and administrators can open its login view.
- A download goes to a file context, not to the disk of the worker.
- The session secret never appears in logs, in run results or in the API.
- Zelkova has no stealth mode and no anti-bot bypass. Deliberate omissions gives the reason.

## Storage

Files follow the same pattern as data: one storage module in front of many storage adapters, all behind access management.

![One storage module in front of every file system](docs/whitepaper/storage.svg)

The adapters are examples; each adds what its system brings beyond the basic file operations.

The storage module is a registry of storage adapters, each configured for one system and given a name, such as `drive` or `nas`. Data contexts decide which system holds which files.

File operations map across systems more cleanly than database operations: get, put, list, and delete cover most of them. Each adapter still carries what its system adds, such as SharePoint site permissions or Google Drive sharing settings, which apply to the adapter's connection credential rather than to each user.

## Model providers

Every model call sends data outside Zelkova, so model providers are the fourth external entity. The LLM provider reaches each one through a model adapter, the same way the data modules reach databases and file systems.

- **Model adapters.** There is one adapter per vendor or self-hosted runtime, registered under a name such as `default` or `private`. Workflows ask the LLM client for a model by name, never for a vendor's API.
- **Allowed models.** Administrators choose which registered models may be used at all.
- **Restricted contexts.** A data context can be marked as restricted and list the models approved for its data, such as a self-hosted model. Once a run has read from a restricted context, the LLM provider lets that run call only those models and refuses any other call.

The restriction applies to the whole run, not to individual values: Zelkova does not track which piece of data reached which prompt, so a run that has touched restricted data is held to the approved models from then on.

```ts
// A context whose data may only reach the self-hosted model
@DataContext('crm', { restricted: { models: ['private'] } })
export class CrmContext { /* ... */ }

// src/app.module.ts
models: {
  default: HostedModelAdapter.configure({ credentials: 'llm-default' }),
  private: SelfHostedModelAdapter.configure({ endpoint: 'http://llm.internal' }),
},
```

**Access to models.** The LLM provider acts for the run's account, so model use is checked per account, the same way data access is:

- **Model permissions.** Each registered model has a permission named after it, such as `model:default` or `model:private`, which roles grant in the roles file like any other permission. Before each call, access management checks that the run's account holds the permission for the requested model. The startup check covers these too: every model a workflow uses must be granted by some role.
- **Budgets.** Administrators set spending limits on model use, per account per month, per workflow, or per run. The LLM provider checks the running total before each call. When a limit is reached, the call is refused and the step fails without retrying, so a person can raise the limit or rerun later.
- **Chat counts too.** The chat session manager's own model calls count against the user's budget and require their model permission, so chat cannot be used to get around either.

Restricted contexts apply on top of these checks: a run needs the model permission and, once it has read restricted data, a model approved for that data.

## API

The web server exposes a JSON REST API under `/v1`. Zelkova generates its OpenAPI description from the schemas that workflows, tools, and context operations already declare, so the documentation cannot drift from the code.

| Group | Endpoint | Purpose |
| --- | --- | --- |
| Runs | `GET /v1/workflows` | Workflows the caller may run, with their input schemas |
|  | `POST /v1/workflows/{name}/runs` | Start a run; returns the run ID |
|  | `GET /v1/runs/{id}` | Status, result or error, and any pending question |
|  | `GET /v1/runs?waiting=mine` | Runs waiting on an answer the caller may give |
|  | `POST /v1/runs/{id}/answer` | Answer a waiting run |
|  | `POST /v1/runs/{id}/cancel` | Cancel a run |
| Chat | `POST /v1/threads/{thread}/messages` | A chat service adapter posts a message; the reply is the chat session manager's answer, question, or the started run's ID |
| Self-service | `GET /v1/me` | The caller's account, roles, and permissions |
|  | `/v1/me/links` | List, start, and remove linked channel accounts |
|  | `/v1/me/grants` | List and revoke client grants |
| Administration | `/v1/admin/accounts` | Create, invite, and suspend accounts, including service accounts |
|  | `/v1/admin/accounts/{id}/roles` | Assign and remove roles |
|  | `/v1/admin/schedules` | Create, edit, pause, and reassign schedules |
|  | `/v1/admin/adapters` | Register and revoke chat service adapters |
|  | `/v1/admin/models` | Set allowed models |
| OAuth | `/auth/oauth2/...` | Standard sign-in and token endpoints, for web sign-in and MCP clients |

Chat service adapters post messages to the chat endpoint and collect questions and results from an outbox endpoint. The table lists the main endpoints; the module specs list all of them, including secrets, budgets, usage, logs, and the read-only views the console uses. Administration is available only through this API, and only to a person signed in with a session. The MCP server exposes workflows, never administrative actions, and administrator permissions do not apply through OAuth tokens, chat service adapters, or service accounts. Administrative actions change who may do what, so they are the actions prompt injection would target.

| Caller | Credential | Acts as |
| --- | --- | --- |
| A person in a web app | Session from Zelkova sign-in | That person's account |
| A program or MCP client | OAuth access token from a client grant | The granting account, narrowed by the grant |
| A registered chat service adapter | The adapter's own credential, plus the platform user ID on each request | The account linked to that platform user |
| An automation, such as CI | OAuth client credentials of a service account | That service account |

## Deployment

A Zelkova application is one container image with one process type, deployed on infrastructure dedicated to one organization, with PostgreSQL as its system store and a key store holding its master key.

- **Packaging.** The developer's TypeScript project — workflows, tools, contexts, roles, and the application module — builds into one image. Every instance serves requests and runs workflows. To scale, run more identical instances behind a load balancer. The scheduler runs on every instance; each firing's idempotency key stops two instances from starting the same scheduled run.
- **System store.** PostgreSQL is required in v0. The run engine keeps its queue and saved steps there, notifications and advisory locks coordinate instances, and stored results rely on its encryption and retention jobs. A managed PostgreSQL service must be reached through a direct connection, not a transaction-mode pooler, which drops notifications and session advisory locks.
- **Browser worker.** From milestone 7, an application with a browser adapter also runs a browser worker: a separate container on the official Playwright image. Browser module describes it.
- **Configuration.** The application module is identical in every environment. Values that differ, such as hostnames, ports, and model endpoints, come from environment variables or a per-environment config file. Neither ever holds a secret; configuration only names secrets, as in `credentials: 'crm-db'`.

### Secrets

Zelkova keeps connection credentials, model API keys and the client secrets of sign-in and channel-linking providers in the system store, encrypted. Zelkova keeps the credentials that it issues itself only as hashes, for example chat service adapter credentials and invitation links. A data key encrypts each secret, and a master key encrypts the data keys. The key store holds the master key: a key service such as AWS KMS, Google Cloud KMS, or HashiCorp Vault. For development, tests, and trials, an environment variable can stand in for the key store. But it is no key store at all: whoever copies the machine has the key and the database together. Zelkova therefore refuses to start in production with the key in an environment variable. Administrators set secrets through the admin API, and secrets are write-only: once stored, no API returns them. Stored run results and logs use the same encryption. Fetching secrets from an external secret manager by reference is future work.

From milestone 7, a secret store holds each connection credential, model API key and client secret. An instance uses one store. The default store, `database`, keeps each value in the Zelkova database, encrypted, as before milestone 7. An administrator writes each value on the Secrets page, and no API gives it back. So a small organization needs no secret service outside Zelkova.

A store outside Zelkova is the other choice, and 1Password is the first one. Then the Zelkova database holds only the name and the reference of each secret, for example `op://Zelkova/crm-db/password`. Zelkova only reads that store, and an administrator writes each value there. So a stolen copy of the database and the master key holds no connection credential, model API key or client secret. It still holds the password hashes and the TOTP secrets of the accounts, and the sessions that Zelkova writes itself.

Each instance reads the secrets at startup, and keeps the last good values in memory. It checks the secret store for a change every 15 minutes, and an administrator can start a reload. A failed read keeps the old value in use. Run data and logs stay encrypted with the data keys and the master key. The keys that Zelkova makes for itself, such as the key of its sessions, stay there too. A store outside Zelkova only reads, so it cannot hold them.

A store outside Zelkova needs its own credential, for example the token of a 1Password service account. That token comes from the environment, as the master key settings do. A person who reads the environment of an instance gets the token, and with it each secret of the vault. So the platform's secret manager injects the token, and the service account reads only one vault. For development and tests, environment variables can stand in for the secret store. Zelkova refuses that stand-in in production, as it refuses the environment key.

### Who runs what

Most organizations that adopt Zelkova have little IT staff of their own. So each deployment states, part by part, who provides it and who keeps it running: the organization, or an **operator**, meaning the company that builds and installs Zelkova for the organization and maintains it under contract. Three arrangements cover the cases. v0 is offered in arrangements A and B; arrangement C runs the same software but is not supported in v0.

| Part | A. Operated for the organization | B. On the organization's machines, maintained by the operator | C. Run by the organization |
| --- | --- | --- | --- |
| Zelkova instances, upgrades, and monitoring | Operator, in its own cloud | Operator, remotely | Organization |
| PostgreSQL and its backups | Operator | Operator, remotely | Organization |
| Key store and the master key | Decided per organization: the operator's key service, or the organization's own cloud account | Decided per organization, as in A | Organization |
| Domain name and TLS certificate | Operator | Operator | Organization |
| Network path to the organization's data | The organization's Tailscale network, with a subnet router in its office; see below | Inside the organization's network | Inside the organization's network |
| Credentials for data sources and model providers | Entered by the organization's administrators, or by the operator when invited | The same | Organization |
| Chat adapters, such as the Slack service | Operator | Operator | Organization |
| Workflows, tools, and data contexts | Usually the operator, who wrote them | Usually the operator | The organization, or the operator under contract |
| Accounts, roles, approvals, and budgets | The organization's owner and administrators | The same | The same |

**What the organization always provides.** An owner: one person who accepts the first invitation, invites colleagues, and assigns roles. An account on each system Zelkova reads, with only the rights its workflows need. And the decisions only it can make: who may run and approve what, which models may see its data, and what it will spend. Arrangement A asks nothing more. Arrangement B also needs a server or a cloud account that can run containers, outbound internet access for upgrades, model providers, and the key service, and a way for the operator to reach it. An instance needs the key service each time it starts; once running, it keeps working through an internet outage, but a restart during one fails. Arrangement C needs staff who can run PostgreSQL, a key service, and rolling upgrades.

**Who can read what.** Whoever holds both the database and the key store can decrypt everything Zelkova keeps. In arrangement A the operator holds both unless the organization keeps the key store, and the contract says which. An organization that wants its data out of the operator's reach keeps the key store in a cloud account of its own and grants the deployment use of it; revoking that grant locks every copy of the data, backups included. The operator's staff get Zelkova accounts only when the organization's owner invites them, and every change they make is in the admin log like anyone else's.

**Reaching the organization's data.** In arrangement A, Zelkova runs in the operator's cloud while a NAS or an internal database may sit in the organization's office. Cloud systems such as Google Drive, S3, or a hosted CRM need nothing more. For systems in the office, v0 uses Tailscale, a private network that each machine joins by opening a connection outward, so no port is opened toward the office:

1. **The organization owns the network.** It creates its own Tailscale network, a tailnet, on its own account and plan, and invites the operator's staff into it as administrators. It can remove them, and with them Zelkova's access, at any time, much as it can with its own key store.
2. **One device in the office routes to the systems.** An always-on device in the office runs Tailscale as a subnet router, so Zelkova reaches the NAS and the database without anything installed on them. The operator can supply this device ready configured.
3. **Zelkova joins as a tagged device.** Each Zelkova instance joins the organization's tailnet with an auth key that the tailnet issues, and the tailnet's access rules let it reach only the systems its adapters use.

Tailscale's node sharing, which shows one machine to an outside user without an invitation, does not fit: it does not carry a subnet router's routes, and tagged devices such as Zelkova's instances cannot use a shared machine. An organization that cannot keep a Tailscale account of its own joins the operator's network instead, through the same kind of office device; the operator then keeps one network per organization, so that no organization's office is ever reachable from another's. In arrangement B, Zelkova runs inside the office network and needs no route to its data; the same tailnet can carry the operator's remote maintenance. Running Tailscale inside the operator's containers, and as a subnet router beside a customer's NAS, is to be confirmed in a trial before the first deployment.

**Managed PostgreSQL.** A hosted PostgreSQL service works as the system store, reached through its direct connection: Zelkova's notifications and advisory locks do not pass through a transaction-mode connection pooler.

### Upgrades

An upgrade runs in two steps:

1. **`zelkova migrate`** runs once, before the rollout. It applies database migrations and cancels in-progress runs of workflows whose version changed, recording the reason on each run.
2. **A rolling restart** replaces instances one by one. Each instance takes only runs of workflow versions present in its own code, so while old and new instances run side by side, a new run of a changed workflow waits in the queue until a new instance picks it up. A run that an old instance starts at the old version during the rollout is cancelled by the first new instance, with the same recorded reason.

### Backup and recovery

Two things must be backed up, and kept apart from each other: the PostgreSQL database, which holds all of Zelkova's state, and the master key. The application image can always be rebuilt from code.

Restoring the database returns Zelkova to the moment of the backup. Runs that were in progress resume from their saved steps, so steps that ran after the backup run again.

Losing the master key cannot be undone. Every encrypted value becomes unreadable: stored secrets, run inputs and results, and the data in logs. Accounts, roles, schedules' timing, and the plain record of what ran survive, so administrators can enter the secrets again and carry on, but past results are gone. The key store's own backup and access controls protect the master key, and whoever runs the key store, the organization or its operator, is responsible for both.

From milestone 7, with a store outside Zelkova, the database holds no connection credential, model API key or client secret. So a lost master key loses none of them. That store keeps them, and its own backup protects them. With the default `database` store, a lost master key loses the secrets too, and an administrator enters them again. A lost master key still ends each session, because the master key protects the key of the sessions. Each TOTP factor also stops working. `zelkova accounts reset-factors` gives each person a new invitation.

## Related work

Zelkova shares its user-facing design with open-source agent gateways such as OpenClaw and Hermes Agent, but differs in who it serves, its unit of work, and how it reaches data. Both projects put one long-running gateway between many messaging channels and an agent loop, with a built-in scheduler and a pluggable model layer; that half of Zelkova follows the same pattern.

|  | Zelkova | OpenClaw | Hermes Agent |
| --- | --- | --- | --- |
| Built for | Organizations running automated workflows | One person's assistant | One person's assistant that learns over time |
| Unit of work | A named workflow with an input schema | A conversation turn in a session | A conversation turn in a session |
| User side | Web and MCP servers; adapters for messaging apps | One gateway owning all channels (WhatsApp, Telegram, Slack, Discord, …) | One gateway with 28 platform adapters; can also run as an MCP server |
| Trust model | Many users in one organization per deployment; one Zelkova account per person, linked to each channel; access checked per operation | One trusted operator per gateway; separate gateways per tenant | No multi-user access model documented |
| Data access | Data contexts over database and storage adapters, behind access management | Tools on the host: shell, files, browser, plugins | Tools on the host, plus MCP servers |
| Scheduler | Scheduled tasks, dispatched through the router | Built-in cron in the gateway | Built-in cron in the gateway |
| Tool registry | One registry file | Tool profiles with allow and deny rules | One registry; tools self-register at import |
| Memory and skills | None: workflows and data define how an organization works | Memory files and skills | Memory files and skills |
| Execution sandbox | Data-level, through access management | Optional container or remote sandbox | Pluggable backends (Docker, SSH, Modal, …) |

The gateways are built to read a person's intent and act for them, so they manage chat sessions, memory, and an open-ended agent loop. Zelkova is built to run an organization's automated workflows against its own data, so it puts its effort into routing, identity, and governed data access instead.

### Competitors

Beyond the personal gateways, several frameworks and platforms now run agent workflows that survive restarts and pause for people. They fall into four groups.

| Group | Examples | What they share with Zelkova | Where Zelkova differs |
| --- | --- | --- | --- |
| Code-first agent frameworks | Mastra, LangGraph with LangSmith Deployment, Microsoft Agent Framework, Inngest AgentKit | Workflows written in code that save their state, pause for a person's approval, and resume. Mastra and LangGraph are the closest: Mastra is TypeScript and can publish its tools and agents as an MCP server | They center on the agent and its workflow. Who the caller is and what data they may touch is left to the application, through custom authentication hooks, or sold as an enterprise tier, such as Mastra's team roles or RBAC in LangSmith Deployment. Zelkova makes per-person accounts and per-operation data checks part of the core |
| Durable execution engines | Temporal, Restate, DBOS Transact, Vercel Workflow DevKit | Steps whose results are saved, so a run survives a crash and resumes without repeating finished work. Each now integrates with popular agent SDKs | They are building blocks, not application frameworks: they have no router, identity, access management, model governance, or MCP server. Zelkova could run on one of them; see Tech stack |
| Self-hosted workflow platforms | n8n, Dify | Self-hosted workflows that call models and can be exposed to MCP clients as tools | Workflows are drawn in a visual editor rather than written and reviewed as code. Single sign-on, role-based access, and audit logs are paid enterprise features. Access control decides who may edit or run a workflow; it does not check each data read against the person who started the run |
| Managed agent platforms | Amazon Bedrock AgentCore | A governed gateway in front of tools, identity passed from the user to the agent, and policies, written in Cedar, that decide which tool calls are allowed | It is a set of managed AWS services rather than a framework an organization runs itself, and its policies govern tool calls at the gateway, not the domain operations behind them |

No single competitor combines what Zelkova puts in one self-hosted process: one account per person across web, MCP, and chat channels; a permission check on every data operation, with connection credentials held in one place; approvals of model action calls that only a person can give; per-account model permissions and budgets; and runs that MCP clients follow through the Tasks extension. The closest stacks get there by assembling an agent framework, a durable engine, an identity provider, and a gateway. Zelkova's bet is that organizations want those pieces designed together.

What the competitors do better today: Mastra and LangGraph have mature developer tooling, tracing, and evaluations; Temporal and Restate have years of production use at scale; n8n and Dify let people without programming skills build workflows; AgentCore needs no infrastructure of an organization's own. Zelkova v0 has none of these yet.

### Deliberate omissions

- **Long-term memory.** An organization's knowledge lives in its workflows and its data sources. A separate memory file would be one more entity to manage and keep consistent.
- **Skills.** A skill — reusable instructions for a task — overlaps with a workflow, so Zelkova has only workflows.
- **Machine-level sandboxing.** Container sandboxes isolate local resources such as CPU, memory, and files. Zelkova runs on enterprise machines where the data sources are external, so it sandboxes data instead: access management bounds what every run can read and write.
- **A model that drives the browser.** A browser operation is a deterministic Playwright script. Zelkova does not use a tool such as Stagehand or browser-use, where a model drives the browser. A script does the same thing in each run, and a person can review it like other code. A model in the browser would also read untrusted page text with a live session in its hands.
- **Stealth and anti-bot bypass.** Zelkova does not hide its browser from a site, and it does not solve bot checks. These tools can break the terms of service of a site and bring legal risk. The real session of a person usually does not need them. A developer can add such a plugin in their own adapter code, at their own risk.
- **Sub-agents and context compression.** These serve long, open-ended conversations. Zelkova delegates general chat to chat providers, which call its workflows through the MCP server. For its own messaging channels it keeps only a chat session manager, whose job ends when a workflow starts.

### Sources

- [OpenClaw: security trust model](https://docs.openclaw.ai/gateway/security/trust-model)
- [OpenClaw: scheduled tasks (cron)](https://docs.openclaw.ai/cron-jobs)
- [OpenClaw architecture: how the gateway and agents work](https://www.atlantic.net/cloud-platform/how-openclaw-works/) (Atlantic.Net)
- [How does OpenClaw work?](https://www.godaddy.com/resources/skills/how-does-openclaw-work) (GoDaddy)
- [Hermes Agent documentation](https://hermes-agent.nousresearch.com/docs) (Nous Research)
- [Hermes Agent C4 architecture, v0.16](https://yoniebans.github.io/hermes-architecture/) (community-written)
- [Mastra framework](https://mastra.ai/framework) and [suspend and resume](https://mastra.ai/docs/workflows/suspend-and-resume)
- [Mastra review](https://geekflare.com/open-source/mastra/) (Geekflare)
- [LangGraph Platform is now generally available](https://blog.langchain.com/langgraph-platform-ga) and [custom authentication and access control in LangGraph](https://blog.langchain.com/custom-authentication-and-access-control-in-langgraph) (LangChain)
- [Microsoft Agent Framework overview](https://learn.microsoft.com/agent-framework/overview/agent-framework-overview)
- [Inngest durable agents](https://www.inngest.com/docs/learn/durable-agents)
- [Temporal AI framework integrations](https://temporal.io/blog/ai-framework-integrations)
- [Restate for AI agents](https://docs.restate.dev/ai)
- [DBOS Transact](https://dbos.dev/dbos-transact)
- [Vercel Workflow Development Kit](https://vercel.com/blog/introducing-workflow)
- [n8n enterprise features](https://www.lowcode.agency/blog/n8n-enterprise) (LowCode Agency) and [n8n MCP server guide](https://mcpplaygroundonline.com/blog/n8n-mcp-server-guide) (MCP Playground)
- [Dify](https://dify.ai/)
- [Amazon Bedrock AgentCore: Gateway and Policy permissions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-permissions.html) and [policy sessions and identity propagation](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-session-based-temporal.html)
- [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/)
- [Better Auth MCP plugin](https://better-auth.com/docs/plugins/mcp)

## Programming model

Zelkova aims to be for agent workflows what NestJS and Spring are for web applications: developers write workflows, tools, data contexts, and adapters, and the framework wires them into the router, access management, and logging. This section describes what a developer writes and what Zelkova provides.

Two choices shape everything below:

- **Declarative registration** — workflows, tools, data contexts, and adapters are decorated classes, one application module lists them, and Zelkova registers them at startup.
- **Dependency injection** — the framework hands workflows their tools and LLM client, and hands tools their data contexts, already scoped by access management, instead of code creating its own connections.

### Writing workflows

A workflow is a class decorated with `@Workflow`. It declares a name and an input schema, receives its dependencies through the constructor, and does its work in `run`.

```ts
import { Workflow, WorkflowContext, LlmClient } from '@zelkovajs/core';
import { z } from 'zod';

const Input = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/), // e.g. "2026-11"
  region: z.enum(['kr', 'us', 'eu']),
});

@Workflow({
  name: 'monthly-sales-report',
  description: 'Summarize a month of sales for one region and file the report',
  input: Input,
  version: 1,
  permissions: ['reports:run'],
  answerPermissions: ['reports:approve'],
  timeout: '2h',
})
export class MonthlySalesReport {
  constructor(private readonly llm: LlmClient) {}

  async run(input: z.infer<typeof Input>, ctx: WorkflowContext) {
    const rows = await ctx.step('load-sales', () =>
      ctx.tools.call('sales_by_month', { month: input.month, region: input.region }),
    );

    const draft = await this.llm.generate('draft-report', {
      instructions: 'Write a one-page sales summary for the leadership team.',
      input: rows,
      tools: ['lookup_customer'],
    });

    const { approve } = await ctx.waitForInput({
      question: `Publish the ${input.region} report for ${input.month}?`,
      schema: z.object({ approve: z.boolean() }),
      from: { permission: 'reports:approve' },
      timeout: '3d',
    });
    if (!approve) return { status: 'rejected' };

    const file = await ctx.step('save-report', () =>
      ctx.tools.call('save_report', { path: `monthly/${input.region}/${input.month}.md`, body: draft.text }),
    );
    return { status: 'published', path: file.path };
  }
}
```

- **Input schema.** The router validates every request against it before the run starts, and the MCP server publishes it as the workflow's tool schema, so `monthly-sales-report` becomes an MCP tool with no extra code.
- **Tools only.** The workflow reaches data only through `ctx.tools.call`, using tools listed in the registry file: `sales_by_month` reads from the `crm` context and `save_report` writes to the `reports` context. Calls are type-checked against the registry, and each tool arrives wired to its context and to access management with the run's identity, so the workflow never knows which systems hold the data and never handles credentials.
- **Steps.** `ctx.step(name, fn)` saves each step's result, so a run can resume after a pause or a restart without repeating finished steps. The rules for writing steps are under Runs.
- **Model calls.** `this.llm.generate` goes through the LLM provider. It takes a name, like a step, and is called directly, never inside `ctx.step`: Zelkova saves each model turn and each tool call the model makes as a step of its own, so a run that pauses for an approval or restarts picks up without asking the model again. Passing `tools` lets the model call registered tools, under the same permission checks. Read tools run at once; each call the model makes to an action tool waits for a person's approval.
- **Waiting for input.** `ctx.waitForInput` sets the run's status to waiting. The chat session manager, or an API client, supplies an answer that matches the schema, from an account allowed to give it, and the run continues from there.
- **Result.** The value `run` returns becomes the run's result, which callers fetch by polling the run ID.

### Runs

A run is one execution of a workflow. Zelkova saves every step's result in the system store, so a run survives restarts, retries, and long waits for input.

| State | Meaning | Moves to |
| --- | --- | --- |
| queued | Accepted by the router, not yet started | running, cancelled |
| running | Executing steps | waiting, succeeded, failed, cancelled |
| waiting | Paused at `ctx.waitForInput` | running, failed, cancelled |
| succeeded | `run` returned a result | — |
| failed | A step failed after its retries, or a timeout passed | — |
| cancelled | Stopped by a user or administrator, or by a new version being deployed | — |

**Durable steps.** Each `ctx.step` result is saved under the run ID and step name before the run moves on. After a restart, or when an answer arrives for a waiting run, Zelkova calls `run` again from the top: completed steps return their saved results instead of running again, so the run continues from its first unfinished step. Three rules follow:

- Side effects belong inside steps; code outside steps runs again on every resume.
- Code outside steps must give the same result every time it runs, so reading the clock or generating random values happens inside steps.
- Step names are the keys for saved results, so they must be unique and stable. Waits are keyed the same way: ctx.waitForInput takes an optional name, and unnamed waits are keyed by their order in the run.

**Versions.** A workflow declares a `version`. Upgrading to a new version cancels runs still in progress on older versions and records the reason, so a run never resumes under code it did not start with. The migrate step that does this is described under Deployment.

**Stored results.** A step's saved result can hold organization data, such as the rows a context returned or a drafted report. Zelkova therefore treats run results and logs like the data they came from:

- They are encrypted at rest in the system store.
- Only the account that started the run and administrators can read them.
- They are deleted a set time after the run ends: 30 days by default, configurable per workflow.

**Errors and retries.** A step can set its own retry policy and timeout:

```ts
const rows = await ctx.step(
  'load-sales',
  () => ctx.tools.call('sales_by_month', { month: input.month, region: input.region }),
  { retry: { attempts: 3, backoff: 'exponential' }, timeout: '30s' },
);
```

- By default, a step retries a transient error with backoff, for example a network failure or a rate limit from the LLM provider. A step also retries its own step timeout. It does not retry a timeout from an adapter call, because that call already waited its full limit. Adapters and tools mark these errors as transient. The runtime treats an error that nobody classified as permanent. So a retry never makes a bug repeat its side effects.
- Permanent errors are never retried: a permission denial, input that fails its schema, or a `NonRetryableError` thrown by workflow code.
- When retries run out, the run fails. It records the step name, the error type, and the message, which callers see when they poll the run.

**At-least-once steps.** A step's result is saved only after the step finishes. If an instance stops between a step's side effect and that save, or a step times out after the other system already acted, the step runs again when the run resumes. Steps therefore run at least once, never guaranteed exactly once, and side effects must be safe to repeat:

- **Idempotency keys.** Each step receives `ctx.idempotencyKey`, built from the run ID and step name. It stays the same across retries and resumes, so adapters and tools can pass it to systems that deduplicate by key, such as payment and email APIs.
- **Unsafe tools.** A tool with side effects declares `repeatSafe: false` when repeating it could do harm and its system cannot deduplicate. If a step calling such a tool fails or is interrupted, Zelkova does not retry it: the run fails and records the step, so a person can check whether the action happened.

**Timeouts and cancellation.** A workflow sets a timeout for the whole run, not counting time spent waiting for input, and each wait sets its own. A wait that times out fails the run, unless it declares a `default` answer to continue with. The account that started a run, or an administrator, can cancel it through the API. The current step receives an abort signal through `ctx.signal`, no further steps start, and the run ends as cancelled.

**Who may run a workflow.** A workflow declares the permissions needed to start it, such as `reports:run`. The router checks them before creating a run, and the MCP server and chat session manager offer each caller only the workflows they may run. Permission to run a workflow grants no data access: every context operation still checks the caller's own permissions, so a workflow can never act with more access than the person who started it. A scheduled run needs the same permissions, held by the account assigned to its schedule.

**Who may answer a wait.** By default, only the account that started the run can answer `ctx.waitForInput`. A wait can open this up with `from`:

- `from: { permission: 'reports:approve' }` lets any account holding that permission answer. The workflow declares that permission in `answerPermissions`, so a role can grant it.
- Adding `excludeStarter: true` stops the person who started the run from approving their own request.

An answer from any other account is refused, whether it arrives through the API or a chat thread. Every answer is recorded with the account that gave it. The run keeps acting with the permissions of the account that started it, not the approver's.

### Writing tools

A tool is a class decorated with `@Tool`. It declares a name, an input schema, the permissions a caller needs, and its effect — read or action, as described under Tools — and does its work in `handle`.

```ts
// src/tools/lookup-customer.tool.ts
import { Tool, Context } from '@zelkovajs/core';
import { z } from 'zod';
import { CrmContext } from '../contexts/crm.context';

@Tool({
  name: 'lookup_customer',
  description: 'Find a customer by email address',
  input: z.object({ email: z.string().email() }),
  permissions: ['crm:read'],
  effect: 'read',
})
export class LookupCustomer {
  constructor(@Context('crm') private readonly crm: CrmContext) {}

  async handle({ email }: { email: string }) {
    return this.crm.customerByEmail({ email });
  }
}
```

Every tool is listed in one registry file. A tool that only exposes a context operation, like `LookupCustomer` above, needs no class: `fromOperation` turns the operation into a tool and reuses its input schema and permissions.

```ts
// src/tools/index.ts — the tool registry
import { fromOperation } from '@zelkovajs/core';
import { SendInvoice } from './send-invoice.tool';

export const tools = [
  // The same tool as the LookupCustomer class, without the class
  fromOperation('crm.customerByEmail', {
    name: 'lookup_customer',
    description: 'Find a customer by email address',
  }),
  fromOperation('crm.salesByMonth', {
    name: 'sales_by_month',
    description: 'Sales for one region and month',
  }),
  fromOperation('reports.put', {
    name: 'save_report',
    description: 'Save a file in the reports location',
  }), // a write, so an action tool
  // A tool with logic of its own stays a class
  SendInvoice,
];
```

A context operation is reachable from workflows and models only once it is listed here. Workflows cannot inject data contexts: `@Context` is available only inside tool classes.

- **Calling a tool.** A workflow calls a tool directly with `ctx.tools.call('lookup_customer', { email })`, or hands it to the model through `llm.generate({ tools: [...] })`. Either way, the input is validated against the schema and the call is logged against the run. Tool calls are typed from the registry, so tool names and inputs are checked when the workflow is compiled.
- **Permissions.** Before each call, access management checks that the run's caller holds every listed permission. A call without them is refused and logged.
- **Registry.** Only listed tools exist. At startup, Zelkova checks each tool's schema and dependencies and refuses to start if any is invalid.
- **Repeat safety.** A tool that acts outside Zelkova passes `ctx.idempotencyKey` to its system, or declares `repeatSafe: false` when it cannot be made safe to repeat, as described under Runs.

### Writing data contexts

A data context is a class decorated with `@DataContext`. It receives adapters by name and exposes domain operations, each with an input schema, permissions, and a failure policy.

```ts
// src/contexts/crm.context.ts
import { DataContext, Operation, DataSource } from '@zelkovajs/core';
import type { DataAdapterClient, FileAdapterClient } from '@zelkovajs/core';
import { z } from 'zod';

@DataContext('crm')
export class CrmContext {
  constructor(
    @DataSource('crm-db') private readonly db: DataAdapterClient,
    @DataSource('drive') private readonly drive: FileAdapterClient,
    @DataSource('nas') private readonly nas: FileAdapterClient,
  ) {}

  @Operation({
    input: z.object({ month: z.string(), region: z.enum(['kr', 'us', 'eu']) }),
    permissions: ['crm:read'],
  })
  salesByMonth(input: { month: string; region: string }) {
    return this.db.execute('salesByMonth', input);
  }

  @Operation({ input: z.object({ email: z.string().email() }), permissions: ['crm:read'] })
  customerByEmail({ email }: { email: string }) {
    return this.db.execute('customerByEmail', { email });
  }

  @Operation({
    input: z.object({ customerId: z.string() }),
    permissions: ['crm:read'],
    onSourceFailure: 'partial', // return what is available, marked incomplete
  })
  async contractsFor({ customerId }: { customerId: string }) {
    const [current, archived] = await Promise.all([
      this.drive.list(`contracts/${customerId}/`),
      this.nas.list(`archive/contracts/${customerId}/`),
    ]);
    return [...current, ...archived];
  }
}
```

- **Typed domain API.** Tools call `crm.contractsFor({ customerId })` with type checking, instead of naming tables, folders, or systems.
- **Sources by name.** `@DataSource('drive')` refers to an adapter registered in the application module. The context never sees connection details or credentials.
- **Failure policy.** With `onSourceFailure: 'partial'`, a failing adapter call returns an empty result and the operation's result is marked incomplete. The default, `'fail'`, fails the operation.

A context that only routes files by path needs no class. It is declared in the application module:

```ts
fileContext('reports', {
  routes: { 'monthly/': 'drive', 'archive/': 'nas' }, // path prefix -> adapter
  writeTo: 'drive', // new files always go to one source
  permissions: { read: 'reports:read', write: 'reports:write' },
})
```

### Writing adapters

Each kind of adapter implements a small interface; Zelkova supplies everything around it.

| Kind | The adapter author writes | Zelkova provides |
| --- | --- | --- |
| Chat service adapter | Receiving platform events and sending replies | Calls to the chat session manager, identity resolution and account linking, reading the outbox, and relaying questions (`@zelkovajs/adapter-kit`) |
| Database adapter | The operations it supports and how to run them on the system | Source registry, credentials, permission checks, logging |
| Storage adapter | get, put, list, and delete on the system | Location registry, credentials, permission checks, logging |
| Model adapter | Sending a request to one vendor or self-hosted runtime and returning its response | Model registry, API keys, allowed-model and restricted-context checks, usage logging |
| Browser adapter | Operations as Playwright scripts, and a session check | The browser worker, one browser context for each run, the session load and save, allowed origins, the re-login wait, permission checks, logging |

**Chat service adapter.** It runs as a separate service, outside the core. The author implements two methods; the kit handles the conversation with Zelkova.

An adapter that can show buttons adds one optional method, `sendRich`. The kit then offers Start and Cancel for a confirmation, and a button per choice for a yes-or-no or short multiple-choice question. A button carries no authority: Zelkova still checks whether the person who pressed it may answer.

```ts
import { ConversationalAdapter } from '@zelkovajs/adapter-kit';
import type { WebClient } from '@slack/web-api';
import type { SocketModeClient } from '@slack/socket-mode';

export class SlackAdapter extends ConversationalAdapter {
  constructor(private readonly slack: WebClient, private readonly events: SocketModeClient) {
    super();
  }

  // Platform event -> Zelkova. The kit posts it to the chat session manager.
  async start() {
    this.events.on('message', ({ event }) =>
      this.receive({
        thread: `${event.channel}:${event.thread_ts ?? event.ts}`,
        platformUser: event.user, // Zelkova maps this to an account
        text: event.text,
      }),
    );
  }

  // Zelkova -> platform. The kit calls this with answers, questions, and results.
  async send(thread: string, text: string) {
    const [channel, ts] = thread.split(':');
    await this.slack.chat.postMessage({ channel, thread_ts: ts, text });
  }
}
```

**Database adapter.** It declares the operations it supports and runs them. This Postgres adapter exposes only named, reviewed queries, so neither workflows nor models can send arbitrary SQL.

```ts
import { DatabaseAdapter, DataAdapter, AdapterOperation, AdapterCallContext } from '@zelkovajs/core';
import { Pool } from 'pg';

type Query = AdapterOperation & { sql: string }; // an input schema, an effect, and the reviewed SQL

@DatabaseAdapter({ kind: 'postgres' })
export class PostgresAdapter implements DataAdapter {
  constructor(private readonly config: { host: string; database: string; credentials: string; operations: Record<string, Query> }) {}

  operations() {
    return this.config.operations; // e.g. salesByMonth, customerByEmail
  }

  private pool?: Pool;

  // Access management calls open with the secret named in credentials, and on a fresh instance whenever it changes.
  async open(credential: string) {
    this.pool = new Pool({ host: this.config.host, database: this.config.database, password: credential });
  }
  async close() {
    await this.pool?.end();
  }

  async execute(operation: string, input: Record<string, unknown>, ctx: AdapterCallContext) {
    const { sql } = this.config.operations[operation];
    return this.pool!.query(sql, input);
  }
}
```

**Storage adapter.** It implements four file operations, plus open and close; Zelkova adds the registry, credentials, and checks.

```ts
import { StorageAdapter, FileAdapter, AdapterCallContext } from '@zelkovajs/core';

@StorageAdapter({ kind: 's3' })
export class S3Adapter implements FileAdapter {
  constructor(private readonly config: { bucket: string; credentials: string }) {}

  async open(credential: string) { /* create the S3 client */ }
  async close() { /* destroy it */ }

  async get(path: string, ctx: AdapterCallContext) { /* GetObject */ }
  async put(path: string, body: Uint8Array, options: { contentType?: string }, ctx: AdapterCallContext) { /* PutObject */ }
  async list(prefix: string, options: { cursor?: string; limit: number }, ctx: AdapterCallContext) { /* ListObjectsV2 */ }
  async delete(path: string, ctx: AdapterCallContext) { /* DeleteObject */ }
}
```

**Browser adapter.** It declares a session check and its operations. Each operation gets a page in a new browser context, with the session of the connection already loaded. Zelkova opens and closes the browser context, saves the refreshed session, and blocks the origins that the connection does not allow.

```ts
import { BrowserAdapter, BrowserOperation } from '@zelkovajs/adapter-browser';
import type { Page } from 'playwright';
import { z } from 'zod';

const portal = 'https://portal.supplier.example';

@BrowserAdapter({ kind: 'supplier-portal' })
export class SupplierPortalAdapter {
  // The session check: cheap, and it opens one page
  async isLoggedIn(page: Page) {
    await page.goto(`${portal}/account`);
    return page.getByRole('button', { name: 'Log out' }).waitFor({ timeout: 5_000 }).then(() => true, () => false);
  }

  @BrowserOperation({ input: z.object({ month: z.string() }), effect: 'read' })
  async monthlyTotals(page: Page, { month }: { month: string }) {
    await page.goto(`${portal}/statements?month=${month}`);
    const rows = await page.locator('table#totals tr').allInnerTexts();
    return rows.map((row) => row.split('\t'));
  }
}
```

The application module names the browser connection, not a secret:

```ts
'supplier-portal': SupplierPortalAdapter.configure({
  connection: 'supplier-portal',
  origins: ['https://portal.supplier.example'],
  loginUrl: 'https://portal.supplier.example/login',
}),
```

The code declares the allowed origins, so a change to them goes through a review and a deploy. The connection record holds the owner and the check setting, so a change to them needs no deploy.

### Declaring roles

Application roles are declared in one file. Each role lists the permissions it grants, using the names that workflows, tools, and data contexts declare.

```ts
// src/roles.ts
import { defineRoles } from '@zelkovajs/core';

export const roles = defineRoles({
  'sales-analyst': ['reports:run', 'crm:read', 'reports:read', 'reports:write', 'model:default'],
  'report-approver': ['reports:approve', 'reports:read'],
});
```

The system roles `owner`, `admin`, and `member` are built in and need no declaration. Which accounts hold which roles is not in code: administrators assign roles at runtime, and the assignments live in the system store.

### Application module

One module lists every workflow, tool, role, and data context, and names each adapter that contexts use.

```ts
// src/app.module.ts
import { ZelkovaModule, fileContext } from '@zelkovajs/core';
import { tools } from './tools';
import { roles } from './roles';
import { MonthlySalesReport } from './workflows/monthly-sales-report.workflow';
import { CrmContext } from './contexts/crm.context';
import { PostgresAdapter, DriveAdapter, NasAdapter } from './adapters';
import { crmQueries } from './queries/crm';

@ZelkovaModule({
  workflows: [MonthlySalesReport],
  tools,
  roles,
  contexts: [
    CrmContext,
    fileContext('reports', {
      routes: { 'monthly/': 'drive', 'archive/': 'nas' },
      writeTo: 'drive',
      permissions: { read: 'reports:read', write: 'reports:write' },
    }),
  ],
  adapters: {
    'crm-db': PostgresAdapter.configure({
      host: 'crm-db.internal',
      database: 'crm',
      credentials: 'crm-db', // connection credential held by access management
      operations: crmQueries,
    }),
    drive: DriveAdapter.configure({ sharedDrive: 'Sales' }),
    nas: NasAdapter.configure({ mount: '/mnt/sales-archive' }),
  },
})
export class AppModule {}
```

Each layer changes on its own. Moving contracts from the NAS to Drive changes `CrmContext`. Replacing Postgres with Snowflake changes the `crm-db` line here and the SQL behind its named operations. Workflows and tools change in neither case.

The application module does not list the chat service adapters: they run as separate services and reach Zelkova through the web server.

**Providers.** The module can also list `providers`: plain helper classes, such as a report formatter, that workflows and tools may inject. A provider cannot reach data or models; those stay behind tools and the LLM client.

**Configuration.** Settings live in one file, `zelkova.config.ts`, and any of them can be overridden by an environment variable: `runtime.maxRunning` becomes `ZELKOVA__RUNTIME__MAX_RUNNING`. The application's own values go under `app` and are read with `setting`, as in `host: setting('app.crm.host')`, which is how one application module serves every environment. An unknown or mistyped setting stops startup.

**Commands.** The `zelkova` command runs the application and its upkeep:

| Command | Does |
| --- | --- |
| `zelkova dev` | Runs from source, restarts on changes, and sets up a local database and first owner |
| `zelkova check` | Runs every startup check that needs no database, for CI |
| `zelkova start` | Runs the built application |
| `zelkova migrate` | Applies database migrations before a rollout |
| `zelkova keys rewrap` | Moves to a new master key |
| `zelkova accounts create-owner` | Creates the first owner, or a recovery owner |
| `zelkova config` | Shows the settings in effect and where each came from |

### Testing

Because every dependency is injected, a workflow can be tested without any real system: the testing module replaces contexts, tools, and the LLM provider with fakes, and runs the workflow through the same run machinery as production — steps, waits, retries, and permission checks included. A fake context keeps the real context's input schemas and permission checks, and replaces only what its operations return.

```ts
import { createTestingModule, fakeContext, fakeFileContext, scriptedLlm } from '@zelkovajs/core/testing';
import { tools } from '../tools';

describe('MonthlySalesReport', () => {
  it('drafts the report, waits for approval, and saves it', async () => {
    const reports = fakeFileContext();
    const test = await createTestingModule({
      workflows: [MonthlySalesReport],
      tools,
      contexts: {
        crm: fakeContext(CrmContext, {
          salesByMonth: async () => [{ customer: 'Acme', total: 120_000 }],
        }),
        reports,
      },
      llm: scriptedLlm([{ text: '# Sales summary\nAcme led November.' }]),
      caller: { permissions: ['reports:run', 'crm:read', 'reports:write', 'model:default'] },
    });

    const run = await test.start('monthly-sales-report', { month: '2026-11', region: 'kr' });
    expect(run.status).toBe('waiting');

    await run.answer({ approve: true }, { as: { permissions: ['reports:approve'] } });
    expect(run.status).toBe('succeeded');
    expect(await reports.read('monthly/kr/2026-11.md')).toContain('Sales summary');
  });
});
```

The testing module also covers the cases that are hard to reach in production:

- **Permissions.** Starting a run with a caller who lacks a permission checks that the router or a context operation refuses it.
- **Failures and retries.** A fake can throw a transient error a set number of times, to check that the step retries and then succeeds or fails as expected.
- **Durable steps.** `run.restart()` simulates a crash and resume, and `test.stepCalls()` shows that completed steps were not repeated.
- **Time.** A fake clock advances past step, run, and wait timeouts without waiting — for example `test.clock.advance('3d')` to check what happens when nobody approves.

**Model output.** Model responses vary, so tests treat them at three levels:

| Level | The LLM provider is | Used for |
| --- | --- | --- |
| Scripted | Fixed responses written in the test | Unit tests of workflow logic |
| Recorded | Real responses captured once and replayed | Regression tests that stay fast and repeatable |
| Live | The real model | Evaluations run separately, checking output against schemas and criteria rather than exact text |

**Contexts and adapters.** A context is tested against fake adapters. Each adapter kind comes with a shared conformance suite that every adapter must pass — for example, that a storage adapter lists what it puts and refuses calls without valid credentials — so a new adapter can be trusted before any workflow uses it. In v0 the suites run against local emulators or fakes, never the real system, so behavior that only the real system shows is checked by hand.

## Tech stack

Zelkova is a framework, but most of what it needs already exists as maintained open-source software. The specs assume the choices below; the alternatives are what to weigh if one of them does not hold up. Everything runs on Node.js in the single process that Deployment describes.

| Concern | Choice | Why | Alternatives | Licence |
| --- | --- | --- | --- | --- |
| Language and runtime | TypeScript on Node.js, current LTS | The programming model is decorators and types | Bun or Deno, which the MCP SDK also supports | TypeScript: Apache-2.0. Node.js: MIT |
| Application framework | NestJS on Fastify | Zelkova's decorated classes, modules, and dependency injection follow NestJS; Fastify handles HTTP fast and with schemas | Fastify alone with a small DI container | MIT |
| Schemas | zod 4 | One schema gives validation, TypeScript types, and JSON Schema for MCP and OpenAPI; the MCP SDK requires zod | Valibot or ArkType | MIT |
| Checking stored JSON Schema | Ajv | Answers to waits are checked against the schema stored with the wait | None needed | MIT |
| Database | PostgreSQL 16 or later | The run engine, instance heartbeats, notifications, and transactional admin logs rely on it | None in v0 | PostgreSQL License, a permissive licence |
| SQL access and migrations | Kysely with node-postgres | Typed SQL without an ORM; the specs write their tables in SQL, and `zelkova migrate` can sit on Kysely's migrator | Drizzle, or node-postgres alone | MIT |
| Run execution | DBOS Transact 5.7, without its Conductor service or Enterprise package, under Zelkova's own rules | Waits with answer rules, permissions recomputed on resume, workflow versions, and recovery of lost instances are Zelkova's own rules | A runtime Zelkova writes itself, as the fallback; Temporal or Restate, which each need their own server | MIT. Its optional `@dbos-inc/dbos-enterprise` package is proprietary and is never installed |
| Sign-in and OAuth | Better Auth with its `jwt` and `twoFactor` plugins and `@better-auth/passkey`, plus `@better-auth/mcp` and `@better-auth/oauth-provider` for the OAuth server and `@better-auth/cimd` for Client ID Metadata Documents | Zelkova owns its accounts, and Better Auth supplies passwords, passkeys, two-factor, and an OAuth server that follows the current MCP authorization profile | An external identity provider such as Keycloak or Zitadel, which would give up owning identity | MIT |
| MCP | The official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), with Zelkova's own handlers for the three Tasks methods | The stable implementation of protocol 2026-07-28. The SDK has no Tasks runtime for a server, and `@modelcontextprotocol/ext-tasks` serves only the client side, so Zelkova handles `tasks/get`, `tasks/update`, and `tasks/cancel` itself | A server Tasks module of the SDK, if one comes | Apache-2.0, with some older code still under MIT |
| Model adapters | Each vendor's SDK, or `fetch` for the OpenAI-compatible API (decision 0007) | Zelkova runs its own tool loop, so an adapter only needs one completion call | Any HTTP client for self-hosted runtimes with an OpenAI-compatible API | Apache-2.0 |
| Encryption and master keys | `node:crypto` for AES-256-GCM; `google-auth-library` and the Cloud KMS REST API in `@zelkovajs/key-gcp-kms` | The specs need only authenticated encryption and key wrapping | None needed | Node.js: MIT. `google-auth-library`: Apache-2.0 |
| IDs and schedules | `ulid`; croner | Sortable IDs; cron with IANA time zones and clock changes | UUIDv7; cron-parser | MIT |
| Operational logs | pino | Fast JSON lines on standard output, alongside the logger's records | None needed | MIT |
| Console | React, Vite, TanStack Query and Router, react-jsonschema-form | A static single-page app, with forms generated from workflow and wait schemas | Any framework that builds to static files | MIT; react-jsonschema-form: Apache-2.0 |
| First adapters | `@slack/web-api` and `@slack/socket-mode` for Slack, and discord.js, for chat; googleapis and `node:fs` for mounted NAS shares | v0 ships adapters for PostgreSQL, HTTP APIs, Google Drive, mounted file systems, Anthropic and OpenAI-compatible models, and Slack | Others written against the adapter interfaces | Slack SDK: MIT. discord.js, googleapis: Apache-2.0 |
| Secret store (milestone 7) | `@1password/sdk` 0.6.0 with a service account, in `@zelkovajs/secrets-1password` (decision 0009) | It reads secrets with no added infrastructure and works on each 1Password plan | A 1Password Connect server, through `fetch` | MIT |
| Browser automation (milestone 7) | Playwright, with `run-server` in the browser worker and its official Docker image | Playwright gives the scripts, `storageState` for sessions, and a server that the core reaches over WebSocket | Steel Browser as the worker, with its own sessions and live view; noVNC for the login view if the CDP screencast is not enough. Browserless is under SSPL or a commercial licence, so it is not a dependency. A spike compares the choices and confirms each licence | Playwright, Steel Browser: Apache-2.0. noVNC: MPL-2.0 |
| Testing | Vitest with its SWC transform; PGlite, an embedded PostgreSQL, inside the testing module; Playwright for the console | Tests never connect to a database server, so they need nothing installed and cannot touch real data | Jest | Vitest, unplugin-swc: MIT. PGlite, Playwright, SWC: Apache-2.0 |
| Repository and image | pnpm workspaces built with tsc; Changesets; the public npm registry under the @zelkovajs scope, from a GitHub Actions workflow with trusted publishing; a distroless Node.js image | One package per module, all on one version, and one image per application. tsc keeps the decorator metadata that injection reads, which bundlers built on esbuild, such as tsup, drop | Turborepo or Nx; GitHub Packages, which requires the GitHub owner's name as the scope | pnpm, Changesets: MIT. TypeScript: Apache-2.0. Distroless: Apache-2.0, with Debian packages inside under their own licences |

**Licences.** Every library above allows use in commercial and proprietary software. In November 2026 the whole dependency tree was installed and scanned: 416 packages that ship in Zelkova and 85 build and test tools, all under MIT, Apache-2.0, BSD, ISC, or similar permissive licences, with no GPL or AGPL. Three things need care:

- **DBOS's Enterprise package.** DBOS loads `@dbos-inc/dbos-enterprise`, which is proprietary, only when its configuration turns on auto-upgrade, sharding, suspending waits, external storage, workflow archiving, or a Conductor connection. Zelkova uses none of these. The licence check fails if the package appears in the lockfile.
- **HashiCorp Vault.** Vault is under the Business Source License, which forbids only offering it as a product that competes with HashiCorp's. Zelkova never ships Vault. v0 has no Vault adapter. A later one calls a Vault server that someone already runs.
- **The image.** The distroless base image holds Debian packages, some under LGPL or GPL. An image delivered to an organization carries those packages' licence notices.

An Apache-2.0 package requires that each copy of Zelkova keeps its licence and NOTICE files. A licence check runs in the pre-push hook and in the release workflow. It stops a dependency with a restrictive licence before a merge and before a release.

**Packaging.** Zelkova goes to the public npm registry under the `@zelkovajs` scope and the Apache-2.0 licence. One package, `@zelkovajs/core`, holds every module, the console and the testing module. Each integration with its own third-party dependency, such as an adapter or a model provider, is a separate package. It lists `@zelkovajs/core` as a peer dependency, so a project holds one copy of the core. A GitHub Actions workflow stages each release with trusted publishing. A maintainer approves it with two-factor authentication, and `docs/releasing.md` states the steps. All packages share one version, so a project never mixes them. Milestone 1 was 0.1, and the release after milestone 6 is the next minor version. Snapshot versions come in between for projects that follow closely. A project that uses Zelkova installs `@zelkovajs/core`, `@zelkovajs/cli`, and the adapters it needs. Its tests import `@zelkovajs/core/testing`. Zelkova injects dependencies by constructor type. So that project compiles with TypeScript's `experimentalDecorators` and `emitDecoratorMetadata` settings, with tsc or SWC. It runs its tests through Vitest's SWC transform. Tools built on esbuild drop the metadata that injection reads, and Zelkova refuses to start without it.

**The run engine: build on DBOS Transact.** The hardest code in Zelkova is the engine that saves each step, queues runs, and resumes them after a crash. Temporal and Restate do this well but each need a server of their own, which breaks the one-process deployment. DBOS Transact does not: it is an open-source library, under the MIT license, which permits use inside commercial and proprietary software, and it keeps workflow and step state in the application's own PostgreSQL, with queues, crash recovery, code versions, and cancellation included. Zelkova builds its runs on it and keeps its own rules above it: who may answer a wait, permissions rechecked on resume, approvals, and everything in governance.

One part stays Zelkova's own. With several instances, DBOS relies on a separate service, Conductor, to notice a dead instance and recover its runs, and self-hosted Conductor needs a paid license. Zelkova will not depend on it: its own instance heartbeats detect a dead instance, and a live one asks DBOS to recover that instance's runs.

Waiting for people fits this model. A run that waits gives up its place and holds no memory. When an answer arrives, Zelkova checks who may give it, records it, and resumes the run, which replays its saved steps and reads the answer. Waits happen only between steps, never inside one, which is why a model call is not wrapped in a step: each of its turns and tool calls is a step, and an approval is a wait between two of them.

Zelkova keeps its own record of each run beside DBOS's. DBOS is given only run IDs and encrypted step results, so organization data stays encrypted at rest, and Zelkova's own record guards the tools that must never run twice. DBOS does not run on the embedded PostgreSQL that tests use, which has a single connection. So tests run Zelkova's rules on a small in-memory engine, and a person checks DBOS by hand on a PostgreSQL server.

**Versions to recheck.** Better Auth's MCP plugin and the MCP SDK both changed during 2026. In December 2026 a trial checked `better-auth` 1.7.29 with `@better-auth/mcp`, `@better-auth/oauth-provider`, and `@better-auth/cimd` 1.7.29, and `@modelcontextprotocol/server` 2.4.0. Decision record 0003 states the result, including a manual run with Claude Code 2.1.334, which sends the Tasks extension.

## Milestones

Zelkova is built in vertical slices, not layer by layer. Each milestone is a scenario that people can run from start to finish, and it builds the part of every module that the scenario needs and no more. After each milestone the whole stack works, from the console or a client down to a data source, for a wider set of cases. The specs describe each module complete; a milestone takes from each spec the slice its scenario reaches. The scenarios follow the running example, the monthly sales report.

- **Done means the scenario runs.** A milestone is finished when its scenario passes as an automated test through the testing module and once by hand against a real instance.
- **Each milestone is usable.** A developer could build on the framework as it stands after any milestone.
- **What is left out is written down,** so nobody builds it early.
- **Unknowns are tried early.** Each open technical question is settled in the first milestone that depends on it, not saved for the end.

| Milestone | Scenario | What the framework can do afterwards |
| --- | --- | --- |
| 1. First run | A developer writes the report workflow and runs it from the console | Run a workflow over one database with a model, for one signed-in person |
| 2. Approval | Alice starts the report and Bob approves it before it is saved | Several people with roles; runs that wait for a person; files |
| 3. From an AI assistant | Alice runs the report from Claude, and approves the model's action in the console | MCP clients, OAuth grants, models that call tools under approval |
| 4. Every night, and from Slack | The report runs on a schedule, and Alice starts it from a Slack thread | Scheduled runs, service accounts, chat channels |
| 5. Safe with real data | Restricted data stays with an approved model, budgets hold, secrets stay secret | The governance an organization needs before real data goes in |
| 6. Running for a customer | An operator runs Zelkova for an organization, through crashes and upgrades | Production deployment in arrangements A and B; this is v0 |
| 7. Websites without an API | The nightly report also reads a supplier portal that has no API, and Alice logs in again when its session expires | Automate a website through a real browser, with a shared session that a person renews |

### 1. First run

**Scenario.** A developer creates a project and writes `monthly-sales-report` with one data context over a PostgreSQL table of sales. She starts `zelkova dev` and signs in to the console as the first owner. She starts the workflow from its form; it loads the month's sales in a step, a model drafts the summary, and the console shows the run move from queued to succeeded with the draft as its result. A unit test runs the same workflow with a fake context and a scripted model.

**Builds.**

- Application: the application module, `zelkova.config.ts`, `zelkova dev` with a local database and a development key, and `zelkova migrate`.
- Outbound: one data context and the PostgreSQL adapter with named operations; the LLM provider with one model adapter and `generate` without tools.
- Runtime: the router's admission, runs on DBOS with steps and retries, `fromOperation` tools and `ctx.tools.call`.
- Governance: the system store with migrations and encryption; the logger's best-effort entries; the first owner with password sign-in and sessions; the roles file, with permission checks on starting a workflow and on every operation.
- Users: the web API for starting, reading, and listing runs; console pages for sign-in, workflows, and run detail.
- Testing: `createTestingModule`, fake contexts, scripted models, and the controlled clock.

**Leaves out.** Waits, other accounts, files, MCP, chat, schedules, budgets, restricted contexts, key services, and more than one instance.

**Settles.** Whether DBOS runs on the embedded PostgreSQL in tests, or the testing module needs its in-memory engine.

### 2. Approval

**Scenario.** The owner invites Alice, a sales analyst, and Bob, a report approver, and assigns their roles in the console. Alice starts the report; the run drafts it and waits. Bob finds it in his inbox and approves, and the run saves the report to the shared drive, where Alice finds it. Alice cannot approve her own run, Bob cannot start one, and a report nobody approves within three days fails.

**Builds.**

- Governance: invitations, application role assignment, and suspension, each with an admin log entry written in the change's transaction.
- Runtime: waits with answer rules, a waiting run that continues after an answer, wait and run timeouts, cancellation, and workflow versions, with `zelkova migrate` cancelling runs of an old version; action tools with the effect check, and `repeatSafe`.
- Outbound: the Google Drive and file system storage adapters, and file contexts with routes.
- Console: the inbox, answer forms built from JSON Schema, the People page, cancelling, and steps and logs on the run page.

**Leaves out.** Tool calls by models, MCP, chat, schedules, and budgets. These later milestones also build:

- Milestone 3: client grants, idempotency keys on the web API, and the OpenAPI document.
- Milestone 4: service accounts and their credentials, and adapter registrations and links.
- Milestone 5: restricted contexts, changes to the system role of an account, and the second factor for administrators.
- Milestone 6: upgrades while old and new instances run side by side, and the sweeper tasks for them.
- Each console page and admin route that one of these features needs, such as the Roles, Administrators, Connections, Contexts, and System pages.

**Settles.** How a waiting run gives up its place on DBOS and resumes.

### 3. From an AI assistant

**Scenario.** Alice connects Claude to Zelkova as an MCP client and approves its access on the consent page. She asks Claude for the November report for Korea; Claude calls the workflow's tool and receives a task. During the run the model looks up customers on its own, and when it wants to send an invoice reminder, an action tool, the run waits for a person. Claude tells Alice the approval must be given in the console; she approves there, and Claude's task completes with the report.

**Builds.**

- Governance: the OAuth server for MCP clients, with Client ID Metadata Documents, consent, client grants, revocation, and tokens checked per resource.
- Users: the MCP server with `tools/list`, `tools/call`, quick runs, and the Tasks methods; idempotency keys on the web API; the OpenAPI document of the web API.
- Runtime: the model's tool loop, with each tool call's check, approval, and run kept apart; approvals only a person can give; `autoApprove`.
- LLM provider: model permissions, the setting that allows each model, and usage records.

**Leaves out.** Chat channels, schedules, budgets, and restricted contexts.

**Settles.** The MCP SDK's Tasks module and Better Auth's MCP plugin with the MCP clients people use.

### 4. Every night, and from Slack

**Scenario.** An administrator schedules the report for 02:00 Seoul time every night, run as a service account. In Slack, Alice links her Slack account with a six-digit code and writes "November sales for Korea". Zelkova proposes the workflow and its input, she presses Start, and the approval question and the result arrive in the same thread, where Bob approves with a button.

**Builds.**

- Intake: the scheduler with its policies for missed and overlapping runs; the chat session manager with proposals, confirmation, answers from text, and the outbox.
- Governance: service accounts and their credentials, linking chat accounts, and chat service adapter registrations.
- Users: the adapter kit and the Slack adapter.
- Console: the Schedules, Chat services and Adapters pages, and service accounts on the People page.

**Leaves out.** Discord, budgets, restricted contexts, and production deployment.

**Settles.** The cron library for time zones and clock changes, and DBOS scheduled workflows against a tick of Zelkova's own. Also client credentials in Better Auth, and Slack in Socket Mode with no public URL.

### 5. Safe with real data

**Scenario.** The CRM context restricts its data to a self-hosted model. Zelkova refuses a run that reads it and then asks a hosted model. Alice's monthly model budget runs out, and Zelkova refuses her next model call. Bob's runs go on. Administrators must sign in with a passkey or a second factor. A stolen copy of the database reveals no data key and no run data.

**Builds.**

- Governance: restricted contexts and per-run model restriction, budgets and usage reports, passkeys and two-factor sign-in required for administrators, and the read rules of the logs.
- System store: the key provider as an adapter kind in `@zelkovajs/adapter-kit`, and Google Cloud KMS in `@zelkovajs/key-gcp-kms`. Also `zelkova keys rewrap`, the refusal of the environment key in production, data key rotation, and retention.
- Adapters: the OpenAI-compatible model adapter and the HTTP API adapter.
- Console: the Models, Logs, and Data contexts pages.

**Leaves out.** More than one instance and deployment by an operator. AWS KMS, Vault transit and the S3 adapter come when somebody asks for them (Limitations and future work). The secret store work moves to milestone 7. On 2026-12-07 the user chose a secret store adapter outside Zelkova in place of the database secret store.

**Settles.** Passkeys and two-factor sign-in in Better Auth (decision 0005). Google Cloud KMS as a key provider adapter (decision 0006). The OpenAI-compatible APIs for one model adapter (decision 0007).

### 6. Running for a customer

**Scenario.** An operator deploys Zelkova for an organization in arrangement A. The deployment has two instances in its cloud and a PostgreSQL server that the operator runs, reached through a direct connection. It keeps the master key in a key service, and it reaches the office NAS through the organization's Tailscale network. The operator kills one instance during a run, and the other instance finishes the run. The operator rolls out a new version with `zelkova migrate` and a rolling restart while runs wait for approval. The operator then installs the same application on the office server of another organization in arrangement B.

**Builds.**

- Runtime: instance heartbeats, recovery of lost instances, the sweeper, graceful shutdown, and upgrades while old and new instances run side by side.
- Application: `zelkova check`, health and readiness checks, metrics, and the container image.
- Operations: the procedures to deploy, back up and restore in both arrangements; the Tailscale setup; licence checks in the pre-push hook and the release workflow.
- Console: the System page.

**Leaves out.** Everything in Limitations and future work.

**Settles.** Tailscale inside the operator's containers and beside a customer's NAS. Behavior that needs several instances at once, which the tests cannot automate, is checked by hand on a staging deployment.

After milestone 6, Zelkova is v0.

### 7. Websites without an API

Milestone 7 comes after v0. It needs the scheduler and the chat outbox of milestone 4.

**Scenario.** The sales report also needs the monthly numbers from a supplier portal. The portal has no API. The organization adds a browser connection to the portal and makes Alice its owner. Alice logs in once in the login view, and Zelkova saves the session. Each night the scheduled report run downloads the monthly file from the portal. One night the session check of the run fails. The run waits, and Alice gets a Slack notice. In the morning she logs in again in the login view, and the run continues.

**Builds.**

- Outbound: the browser module, a module of its own beside the database module and the storage module; the browser adapter in `@zelkovajs/adapter-browser`; browser connections with their status and owner, sessions saved with a version check, the session check, allowed origins, and the limit of live browser contexts.
- Deployment: the browser worker on the official Playwright image, reached over WebSocket.
- Runtime: the re-login wait, and the session check that the check setting of a connection starts through the scheduler.
- Users: the CLI login `zelkova-browser login`, then the login view; the re-login notice in the Inbox, and through the outbox as a direct message to the linked Slack account of the owner, outside a run thread.
- Console: the login view.
- Governance: the secret store adapter in `@zelkovajs/adapter-kit`, and 1Password in `@zelkovajs/secrets-1password`. Also the swap of a connection credential after a change in the secret store, and the Secrets page. SPECS.md states them.
- Governance: the `database` secret store, the default store (#712). The user decided on 2026-12-12 to bring back a store in the Zelkova database, so a small organization needs no secret service outside Zelkova. The values of v0.8.0 stay in their table, and the upgrade copies no value.

**Leaves out.** A session for each person, a model that drives the browser, stealth and anti-bot bypass, a login view for Firefox and WebKit, a full browser profile directory (only `storageState`), and a pool of browser workers across hosts.

**Settles.**

- Plain Playwright `run-server` or Steel Browser as the browser worker, the CDP screencast or noVNC for the login view, and the licence and the features of each library.
- Who creates and edits a browser connection, and through which API endpoint and console page.
- How the CLI login and the login view store a session, with which credential, when the owner is not an administrator.
- Which code declares the permission of a connection, such as `connections:supplier-portal`, so that the startup check of the roles file accepts it.
- How an operation hands a download to a file context.
- How a failed session check in a tool step becomes the re-login wait, before the retry rule of the step and the `onSourceFailure` policy of the context see the error.
- Whether a tool with `repeatSafe: false` also gets the re-login wait. The session check runs before the operation script, but the guard of such a tool does not retry its step.
- How the browser worker accepts connections only from the core.
- How long a re-login wait lasts before it fails the run.
- How the browser worker reaches a web app in the office network in arrangement A.
- 1Password as the first secret store adapter (decision 0009). Its manual run against a real vault is still to do.

Decision 0008 settles the first item and the item about the connections to the browser worker. It chooses plain `run-server`, the CDP screencast and a WebSocket. It also states how a step runs again after a re-login wait, and how a download leaves the worker.

## Limitations and future work

Zelkova v0 makes deliberate trade-offs to stay small. Each is listed here with the reason for it. The features Zelkova leaves out by design, such as memory and skills, are covered under Related work.

| Area | v0 limitation | Why |
| --- | --- | --- |
| Data access | Adapters reach every source with one connection credential; Zelkova's permissions are the only per-user check | Keeps identity small and lets scheduled runs work with nobody signed in |
| Secrets | Secrets live encrypted in the system store. From milestone 7, this `database` store is the default, and 1Password is the only store outside Zelkova. An instance uses one store | Small installations need no extra infrastructure. Each store outside Zelkova is one more adapter to build and test against a real account |
| Key services | Google Cloud KMS is the only key service. AWS KMS and Vault transit come when somebody asks for them | Each key service is one more adapter to build and test against a real account |
| Storage adapters | No S3 adapter. It comes when somebody asks for it | No scenario of v0 needs it |
| Tenancy | One organization per deployment | Each organization's data stays in a deployment of its own |
| Hosting | An operator that holds both the database and the key store can read the organization's data; systems in the office are reached through Tailscale, a paid service the organization subscribes to | Most organizations have no IT staff to run Zelkova; keeping the key store lets them hold the operator out |
| Execution | One process type serves requests and runs workflows; long runs occupy a run slot | One image to build, deploy, and reason about |
| System store | PostgreSQL only | The queue, durable steps, and stored results depend on its features |
| MCP | Only clients that support the MCP Tasks extension | Zelkova targets the latest protocol only |
| Progress | Clients poll; there is no progress streaming | Simpler to build and operate |
| Upgrades | A new workflow version cancels in-progress runs of the old one, including runs waiting for approval | A run never resumes under code it did not start with |
| Steps | Steps run at least once; a tool that is unsafe to repeat fails the run instead of retrying | Exactly-once execution with outside systems is not possible |
| Model restriction | Once a run reads a restricted context, all its model calls are restricted | Zelkova cannot track which data reached which prompt |
| Approvals | Every call a model makes to an action tool needs approval unless exempted | The same tracking limit applies to prompt injection |
| Logs | Except for administrative changes, log entries are written in the background, and a crash can lose the last second of them | Logging never slows or fails a run |
| Budgets | Model calls running at the same moment can push spending slightly past a limit | Checking before and recording after avoids reserving budget for every call |
| MCP retries | An MCP client that retries a tool call after a network failure may start a second run | MCP tool calls carry no idempotency key; the web API's do |
| Email | Zelkova sends no email; invitations and password resets are links an administrator passes on | No mail service to configure or secure |
| Browser sessions (milestone 7) | One shared session for each browser connection, which the organization owns; no session for each person | One owner renews one session, and scheduled runs work with nobody signed in |
| Browser login view (milestone 7) | The login view works only with Chromium; Zelkova keeps only `storageState`, not a full browser profile; one browser worker, not a pool across hosts | The CDP screencast is a Chromium feature; the smallest set that the scenario needs |
| Testing | Behavior that depends on several instances using the database at the same moment, such as two instances recovering the same run, has no automated test | Tests run only on an embedded database with a single connection, so they never face a real database |
