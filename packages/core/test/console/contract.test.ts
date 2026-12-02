import { describe, expect, it } from 'vitest';

import type { LogPage as ContractLogPage, Me as ContractMe, RunPage as ContractRunPage } from '../../src/contracts/index.js';
import { LOGS_PERMISSION as LOGGER_LOGS_PERMISSION, LOG_KINDS as LOGGER_LOG_KINDS } from '../../src/logger/index.js';
import { FINISHED_STATUSES as RUNTIME_FINISHED, RUN_STATUSES as RUNTIME_STATUSES } from '../../src/runtime/index.js';
import type { RunView as RuntimeRunView, StartableWorkflow as RuntimeWorkflow } from '../../src/runtime/index.js';
import { SYSTEM_ROLES as ACCESS_SYSTEM_ROLES } from '../../src/access/index.js';
import { ACCOUNTS_PERMISSION as IDENTITY_ACCOUNTS_PERMISSION } from '../../src/identity/index.js';
import { REQUEST_ID_HEADER as SERVER_REQUEST_ID_HEADER } from '../../src/server/index.js';
import type { ConsoleLink as ServerConsoleLink } from '../../src/server/index.js';

import { ACCOUNTS_PERMISSION, FINISHED_STATUSES, LOGS_PERMISSION, SYSTEM_ROLES, LOG_KINDS, REQUEST_ID_HEADER, RUN_STATUSES } from '../../console/src/app/api.js';
import type { ConsoleLink, LogPage, Me, RunPage, RunView, StartableWorkflow } from '../../console/src/app/api.js';

// The console reaches Zelkova only through the API, and its bundle cannot hold the
// server modules. So it keeps its own copy of the API types. These checks fail when
// a copy drifts from the module that owns it.

// The typecheck of the tests fails if a view of the runtime does not fit the type of the console.
const runView = (view: RuntimeRunView): RunView => view;
const workflow = (item: RuntimeWorkflow): StartableWorkflow => ({ ...item, inputSchema: item.inputSchema as Record<string, unknown> });
const consoleLink = (link: ServerConsoleLink): ConsoleLink => link;
const logPage = (page: ContractLogPage): LogPage => page;
const runPage = (page: ContractRunPage): RunPage => page;
const me = (body: ContractMe): Me => body;

describe('the API types of the console', () => {
  it('have the run statuses and the finished statuses of the runtime', () => {
    expect([...RUN_STATUSES]).toEqual([...RUNTIME_STATUSES]);
    expect([...FINISHED_STATUSES]).toEqual([...RUNTIME_FINISHED]);
    expect(typeof runView).toBe('function');
    expect(typeof workflow).toBe('function');
    expect(typeof consoleLink).toBe('function');
    expect(typeof runPage).toBe('function');
    expect(typeof me).toBe('function');
  });

  it('have the log kinds of the logger, its permission and the log page of the contracts', () => {
    expect([...LOG_KINDS]).toEqual([...LOGGER_LOG_KINDS]);
    expect(LOGS_PERMISSION).toBe(LOGGER_LOGS_PERMISSION);
    expect(typeof logPage).toBe('function');
  });

  it('have the permission of the People page and the system roles of access management', () => {
    expect(ACCOUNTS_PERMISSION).toBe(IDENTITY_ACCOUNTS_PERMISSION);
    expect([...SYSTEM_ROLES].sort()).toEqual([...ACCESS_SYSTEM_ROLES].sort());
  });

  it('read the request ID from the header that the server sends', () => {
    expect(REQUEST_ID_HEADER).toBe(SERVER_REQUEST_ID_HEADER);
  });
});
