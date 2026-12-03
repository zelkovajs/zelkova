// Trial 0003: an MCP server with an OAuth 2.1 server, for real MCP clients.
//
// The server holds one person account, the Better Auth OAuth server (mcp(),
// jwt() and cimd()), a sign-in page, a consent page and an MCP endpoint on
// MCP SDK v2. The MCP endpoint serves the Tasks extension with its own
// handlers, because SDK v2 has no Tasks runtime for a server.
//
// Run: node server.mjs. MANUAL.md states the environment variables.
// The log holds no password, token, code or cookie.
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';

import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { getAuthTables } from 'better-auth/db';
import { jwt } from 'better-auth/plugins';
import { createAuthMiddleware } from 'better-auth/api';
import { mcp, requireMcpAuth } from '@better-auth/mcp';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';

const port = Number(process.env.PORT ?? '8787');
const publicUrl = (process.env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');
const legacy = process.env.TRIAL_LEGACY === 'stateless' ? 'stateless' : 'reject';
// true: the server answers a client ID on a *.test host from its own /clients/ route,
// in process. An automated test uses this. A real client never uses a *.test host.
const testCimd = process.env.TRIAL_TEST_CIMD === 'true';
const cimdTestBase = 'https://cimd.test';
const quickRunMs = Number(process.env.TRIAL_QUICK_RUN_MS ?? '10000');
const email = process.env.TRIAL_EMAIL ?? 'alice@example.com';
const password = process.env.TRIAL_PASSWORD ?? randomBytes(12).toString('base64url');
const passwordFromEnv = process.env.TRIAL_PASSWORD !== undefined;

const mcpResource = `${publicUrl}/mcp`;
const apiResource = `${publicUrl}/v1`;
const TASKS = 'io.modelcontextprotocol/tasks';
const CLIENT_CAPS = 'io.modelcontextprotocol/clientCapabilities';

function log(event, data = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
}

// --- The OAuth server -------------------------------------------------------

// The fetch transport of cimd(). A *.test host goes to this server in test
// mode; each other host goes to the pinned public transport of @better-auth/cimd.
async function cimdFetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  log('cimd.fetch', { url: url.href });
  if (testCimd && url.hostname.endsWith('.test')) {
    return fetch(`http://127.0.0.1:${port}${url.pathname}`, { ...init, redirect: 'manual' });
  }
  return fetchClientMetadataResource(input, init);
}

// Zelkova's permissions are not OAuth scopes. The consent page sends the ticked
// permissions as `zelkova_permissions` in the body of /oauth2/consent. This hook
// reads them after a successful consent and writes the grant, as identity would.
const grants = new Map(); // `${userId} ${clientId}` -> { scope, createdAt }
const PERMISSIONS = ['workflow:monthly-report:start', 'workflow:invoice-reminder:start', 'data:customers:read'];

const grantHook = {
  id: 'zelkova-trial-grants',
  hooks: {
    after: [
      {
        matcher: (ctx) => ctx.path === '/oauth2/consent',
        handler: createAuthMiddleware(async (ctx) => {
          const returned = ctx.context.returned;
          const url = returned && typeof returned === 'object' ? returned.url : undefined;
          const session = ctx.context.session;
          const query = new URLSearchParams(ctx.body?.oauth_query ?? '');
          const clientId = query.get('client_id');
          const accepted = ctx.body?.accept === true && typeof url === 'string' && url.includes('code=');
          const ticked = ctx.body?.zelkova_permissions;
          log('consent.after', {
            bodyKeys: Object.keys(ctx.body ?? {}),
            accepted,
            clientId,
            userId: session?.user?.id ?? null,
            ticked: Array.isArray(ticked) ? ticked : null,
          });
          if (!accepted || !session || !clientId) return;
          const all = Array.isArray(ticked) && PERMISSIONS.every((p) => ticked.includes(p));
          const scope = !Array.isArray(ticked) || all ? null : ticked.filter((p) => PERMISSIONS.includes(p));
          grants.set(`${session.user.id} ${clientId}`, { scope, createdAt: new Date().toISOString() });
          log('grant.saved', { userId: session.user.id, clientId, scope: scope ?? 'all' });
        }),
      },
    ],
  },
};

const authOptions = {
  baseURL: publicUrl,
  basePath: '/auth',
  secret: randomBytes(32).toString('hex'),
  trustedOrigins: [publicUrl],
  emailAndPassword: { enabled: true, disableSignUp: true },
  disabledPaths: ['/token'],
  plugins: [
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: '/sign-in',
      consentPage: '/consent',
      resource: mcpResource,
      resources: [apiResource],
      // A client from a CIMD document gets the MCP resource only. This links /v1 too.
      clientRegistrationDefaultResources: [mcpResource, apiResource],
      scopes: ['zelkova', 'offline_access'],
      accessTokenExpiresIn: 3600,
      refreshTokenExpiresIn: 30 * 24 * 3600,
    }),
    cimd({
      fetchClientMetadataResource: cimdFetch,
      metadataProfile: 'mcp-2026-07-28',
      onClientCreated: ({ client }) =>
        log('cimd.client-created', { clientId: client.clientId, name: client.name, redirectUris: client.redirectUris }),
    }),
    grantHook,
  ],
};
// The memory adapter needs one array for each model before the first query.
const memory = Object.fromEntries(Object.keys(getAuthTables(authOptions)).map((model) => [model, []]));
const auth = betterAuth({ ...authOptions, database: memoryAdapter(memory) });

// Sign-up is off, so the trial makes its one person directly.
{
  const ctx = await auth.$context;
  const user = await ctx.internalAdapter.createUser({ email, name: 'Alice', emailVerified: true });
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: await ctx.password.hash(password),
  });
}

// --- Tasks: Zelkova's own handlers ------------------------------------------

// A task here stands for a Zelkova run. Each tool below gives a different run.
const tasks = new Map(); // taskId -> task
const TTL_MS = 60 * 60 * 1000;

function newTask(owner, status, statusMessage) {
  const now = new Date().toISOString();
  const task = { taskId: `run_${randomUUID()}`, owner, status, statusMessage, createdAt: now, lastUpdatedAt: now };
  tasks.set(task.taskId, task);
  return task;
}

function setTask(task, fields) {
  Object.assign(task, fields, { lastUpdatedAt: new Date().toISOString() });
  log('task.state', { taskId: task.taskId, status: task.status });
}

// tasks/get gives the detailed task. A CreateTaskResult from tools/call holds only
// the base fields.
function wire(task, detailed = true) {
  const base = {
    taskId: task.taskId,
    status: task.status,
    statusMessage: task.statusMessage,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    ttlMs: TTL_MS,
    pollIntervalMs: 2000,
  };
  if (!detailed) return base;
  if (task.status === 'input_required') base.inputRequests = task.inputRequests;
  // The requester of @modelcontextprotocol/ext-tasks decodes the inner result as a
  // 2026-07-28 CallToolResult, and that result needs resultType "complete".
  if (task.status === 'completed') base.result = { resultType: 'complete', ...task.result };
  if (task.status === 'failed') base.error = task.error;
  return base;
}

function textResult(text) {
  return { content: [{ type: 'text', text }], isError: false };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Wait up to quickRunMs for a run, as router.settle would.
async function settle(task, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && task.status === 'working') await sleep(100);
  return task;
}

const TOOLS = [
  {
    name: 'quick_report',
    description: 'A run that ends in about one second. The result comes back with no task.',
    inputSchema: { type: 'object', properties: { country: { type: 'string' } } },
  },
  {
    name: 'slow_report',
    description: 'A run that takes about 20 seconds. The call returns a task.',
    inputSchema: { type: 'object', properties: { country: { type: 'string' } } },
  },
  {
    name: 'invoice_reminder',
    description:
      'A run that stops for an approval that only a person can give in the console. ' +
      'The task shows input_required with a link to the console.',
    inputSchema: { type: 'object', properties: { customer: { type: 'string' } } },
  },
  {
    name: 'ask_month',
    description: 'A run that asks the caller for a month with a form, then ends.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function startRun(name, args, owner) {
  const task = newTask(owner, 'working', 'The run is in progress.');
  if (name === 'quick_report') {
    setTimeout(() => setTask(task, { status: 'completed', statusMessage: 'Done.', result: textResult(`Quick report for ${args.country ?? 'KR'}.`) }), 1000);
  } else if (name === 'slow_report') {
    setTimeout(() => {
      if (task.status === 'working') setTask(task, { status: 'completed', statusMessage: 'Done.', result: textResult(`Slow report for ${args.country ?? 'KR'}.`) });
    }, 20000);
  } else if (name === 'invoice_reminder') {
    setTimeout(() => {
      const link = `${publicUrl}/console/runs/${task.taskId}`;
      setTask(task, {
        status: 'input_required',
        statusMessage: `A person must approve this action in the Zelkova console: ${link}`,
        humanOnly: true,
        // A humanOnly wait has no form. A URL elicitation carries the console link.
        inputRequests: {
          approval: {
            method: 'elicitation/create',
            params: {
              mode: 'url',
              message: `Approve the invoice reminder to ${args.customer ?? 'ACME'} in the Zelkova console.`,
              url: link,
              elicitationId: task.taskId,
            },
          },
        },
      });
    }, 500);
  } else if (name === 'ask_month') {
    setTimeout(() => {
      setTask(task, {
        status: 'input_required',
        statusMessage: 'The run needs a month.',
        inputRequests: {
          month: {
            method: 'elicitation/create',
            params: {
              mode: 'form',
              message: 'Which month is the report for?',
              requestedSchema: { type: 'object', properties: { month: { type: 'string' } }, required: ['month'] },
            },
          },
        },
      });
    }, 500);
  }
  return task;
}

// Approve or deny a humanOnly wait, as a person would in the console.
function decide(taskId, approve) {
  const task = tasks.get(taskId);
  if (!task || task.status !== 'input_required' || !task.humanOnly) return false;
  setTask(task, { status: 'working', statusMessage: 'Approved. The run continues.', inputRequests: undefined, humanOnly: false });
  setTimeout(() => {
    if (task.status !== 'working') return;
    setTask(task, approve
      ? { status: 'completed', statusMessage: 'Done.', result: textResult('The reminder was sent.') }
      : { status: 'completed', statusMessage: 'Denied.', result: { content: [{ type: 'text', text: 'A person denied the action.' }], isError: true } });
  }, 1000);
  return true;
}

function taskFor(params, owner) {
  const task = tasks.get(params.taskId);
  if (!task || task.owner !== owner) {
    // An unknown task and a task of a different caller give the same error.
    const error = new Error('Task not found');
    error.code = -32602;
    throw error;
  }
  return task;
}

// --- The MCP server ---------------------------------------------------------

// The SDK lifts the reserved _meta keys off the request before the handler runs,
// and gives them to the handler as ctx.mcpReq.envelope.
function capsOf(ctx) {
  const envelope = ctx?.mcpReq?.envelope ?? {};
  return envelope[CLIENT_CAPS] ?? envelope.clientCapabilities ?? null;
}

function buildMcpServer(owner, era) {
  const server = new Server(
    { name: 'zelkova-trial-0003', version: '0.0.0' },
    { capabilities: { tools: {}, extensions: { [TASKS]: {} } } },
  );
  server.setRequestHandler('tools/list', async () => ({ tools: TOOLS }));
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args = {} } = request.params;
    const caps = capsOf(ctx);
    log('tools/call.envelope', { keys: Object.keys(ctx?.mcpReq?.envelope ?? {}), caps });
    if (!TOOLS.some((t) => t.name === name)) return { content: [{ type: 'text', text: `Unknown tool ${name}` }], isError: true };
    if (era === 'legacy') {
      // TRIAL_LEGACY=stateless only. A 2025-era client cannot take a task, so the
      // call waits up to 60 seconds and gives the status message as text.
      const task = await settle(startRun(name, args, owner), 60000);
      log('tools/call.result', { taskId: task.taskId, direct: true, era, status: task.status });
      return task.status === 'completed' ? task.result : textResult(`Run ${task.taskId}: ${task.status}. ${task.statusMessage}`);
    }
    if (!caps?.extensions?.[TASKS]) {
      const error = new Error('Missing required client capability');
      error.code = -32021;
      error.data = { requiredCapabilities: { extensions: { [TASKS]: {} } } };
      throw error;
    }
    const task = await settle(startRun(name, args, owner), quickRunMs);
    if (task.status === 'completed') {
      log('tools/call.result', { taskId: task.taskId, direct: true });
      return task.result;
    }
    log('tools/call.result', { taskId: task.taskId, direct: false, status: task.status });
    return { resultType: 'task', ...wire(task, false) };
  });
  const TaskId = z.object({ taskId: z.string() }).passthrough();
  server.setRequestHandler('tasks/get', { params: TaskId }, async (params) => wire(taskFor(params, owner)));
  server.setRequestHandler(
    'tasks/update',
    { params: TaskId.extend({ inputResponses: z.record(z.string(), z.any()).optional() }) },
    async (params, ctx) => {
      const task = taskFor(params, owner);
      // The SDK can lift inputResponses off the params, as it does for a retried request.
      const responses = params.inputResponses ?? ctx?.mcpReq?.inputResponses ?? {};
      log('tasks/update.keys', { taskId: task.taskId, keys: Object.keys(responses) });
      if (task.humanOnly) {
        const error = new Error('Only a person can give this approval, in the console.');
        error.code = -32602;
        throw error;
      }
      const answer = responses.month;
      if (task.status === 'input_required' && answer?.action === 'accept') {
        setTask(task, { status: 'working', statusMessage: 'Answer received.', inputRequests: undefined });
        setTimeout(() => setTask(task, { status: 'completed', statusMessage: 'Done.', result: textResult(`Report for ${answer.content?.month}.`) }), 500);
      }
      return {};
    },
  );
  server.setRequestHandler('tasks/cancel', { params: TaskId }, async (params) => {
    const task = taskFor(params, owner);
    if (['working', 'input_required'].includes(task.status)) {
      setTimeout(() => setTask(task, { status: 'cancelled', statusMessage: 'Cancelled.', inputRequests: undefined }), 200);
    }
    return {};
  });
  return server;
}

const mcpHandler = createMcpHandler(({ authInfo, era }) => buildMcpServer(authInfo?.extra?.sub ?? 'anonymous', era), {
  legacy,
  responseMode: 'json',
  onerror: (error) => log('mcp.error', { message: error.message }),
});

// Log what the client sends, without secrets: the method, the protocol version,
// the client info and the client capabilities.
function logMcpRequest(body, headers, claims) {
  const params = body?.params ?? {};
  const meta = params._meta ?? {};
  log('mcp.request', {
    method: body?.method,
    id: body?.id ?? null,
    headerProtocolVersion: headers.get('mcp-protocol-version'),
    metaProtocolVersion: meta['io.modelcontextprotocol/protocolVersion'] ?? null,
    clientInfo: meta['io.modelcontextprotocol/clientInfo'] ?? params.clientInfo ?? null,
    clientCapabilities: meta[CLIENT_CAPS] ?? params.capabilities ?? null,
    hasTasksExtension: Boolean((meta[CLIENT_CAPS] ?? params.capabilities)?.extensions?.[TASKS]),
    initializeProtocolVersion: body?.method === 'initialize' ? params.protocolVersion : undefined,
    tool: body?.method === 'tools/call' ? params.name : undefined,
    taskId: params.taskId,
    clientId: claims?.azp ?? claims?.client_id ?? null,
    sub: claims?.sub ?? null,
    aud: claims?.aud ?? null,
  });
}

const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const text = await request.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // The SDK answers a body that is not JSON.
    }
    logMcpRequest(body, request.headers, claims);
    const forward = new Request(request.url, { method: request.method, headers: request.headers, body: text });
    const response = await mcpHandler.fetch(forward, { authInfo: { token: 'redacted', clientId: String(claims.azp ?? ''), scopes: String(claims.scope ?? '').split(' '), extra: { sub: claims.sub } } });
    const out = await response.text();
    let summary;
    try {
      const parsed = JSON.parse(out);
      summary = parsed.error ? { error: parsed.error } : { resultType: parsed.result?.resultType, status: parsed.result?.status };
    } catch {
      summary = { raw: out.slice(0, 200) };
    }
    log('mcp.response', { method: body?.method, httpStatus: response.status, ...summary });
    return new Response(out, { status: response.status, headers: response.headers });
  },
  { resource: mcpResource, issuer: `${publicUrl}/auth` },
);

// --- Pages ------------------------------------------------------------------

function page(title, body) {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>` +
      '<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem}label{display:block;margin:.5rem 0}code{word-break:break-all}</style>' +
      `</head><body>${body}</body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

const signInPage = () =>
  page(
    'Sign in',
    `<h1>Sign in to the Zelkova trial</h1>
<form id="f"><label>Email <input name="email" type="email" value="${email}" required></label>
<label>Password <input name="password" type="password" required></label><button>Sign in</button></form><p id="e"></p>
<script>
document.getElementById('f').onsubmit = async (ev) => {
  ev.preventDefault();
  const form = new FormData(ev.target);
  // The signed query of this page goes back as oauth_query. The OAuth server then
  // continues /oauth2/authorize and answers with the next URL.
  const res = await fetch('/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: form.get('email'), password: form.get('password'), oauth_query: location.search.slice(1) }) });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.url) location.assign(data.url);
  else if (res.ok) location.assign('/');
  else document.getElementById('e').textContent = 'Sign-in failed: ' + res.status + ' ' + (data.code ?? '');
};
</script>`,
  );

const consentPage = () => {
  const boxes = PERMISSIONS.map((p) => `<label><input type="checkbox" name="p" value="${p}" checked> ${p}</label>`).join('');
  return page(
    'Consent',
    `<h1>Allow access</h1>
<p>Client: <code id="c"></code></p><p>Requested scope: <code id="s"></code></p><p>Resource: <code id="r"></code></p>
<form id="f">${boxes}<button name="a" value="yes">Allow</button> <button name="a" value="no">Deny</button></form><p id="e"></p>
<script>
const q = new URLSearchParams(location.search);
document.getElementById('c').textContent = q.get('client_id');
document.getElementById('s').textContent = q.get('scope');
document.getElementById('r').textContent = q.getAll('resource').join(' ');
document.getElementById('f').onsubmit = async (ev) => {
  ev.preventDefault();
  const accept = ev.submitter.value === 'yes';
  const ticked = [...document.querySelectorAll('input[name=p]:checked')].map((i) => i.value);
  const res = await fetch('/auth/oauth2/consent', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accept, oauth_query: location.search.slice(1), zelkova_permissions: ticked }) });
  const data = await res.json().catch(() => ({}));
  if (data.url) location.assign(data.url); else document.getElementById('e').textContent = 'Consent failed: ' + res.status;
};
</script>`,
  );
};

function consolePage(taskId) {
  const task = tasks.get(taskId);
  if (!task) return page('Run', '<p>No such run.</p>');
  const waiting = task.status === 'input_required' && task.humanOnly;
  return page(
    'Run',
    `<h1>Run ${task.taskId}</h1><p>Status: ${task.status}</p>` +
      (waiting
        ? `<form method="post" action="/console/runs/${task.taskId}/decide"><button name="d" value="approve">Approve</button> <button name="d" value="deny">Deny</button></form>`
        : ''),
  );
}

// The CIMD documents that the trial itself serves. In test mode the client ID is
// on cimd.test, and cimdFetch answers it from here.
function cimdDocument(name) {
  const base = testCimd ? cimdTestBase : publicUrl;
  const docs = {
    'trial-client.json': { client_name: 'Zelkova trial client', redirect_uris: ['http://127.0.0.1/callback'] },
    // The same fields as https://claude.ai/oauth/claude-code-client-metadata.
    'claude-code-copy.json': {
      client_name: 'Claude Code (copy)',
      client_uri: 'https://claude.ai',
      redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
    },
  };
  if (!docs[name]) return null;
  return {
    client_id: `${base}/clients/${name}`,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...docs[name],
  };
}

// --- Routes -----------------------------------------------------------------

async function route(request) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === '/mcp') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    const hasToken = (request.headers.get('authorization') ?? '').toLowerCase().startsWith('bearer ');
    if (!hasToken) log('mcp.no-token', { headerProtocolVersion: request.headers.get('mcp-protocol-version') });
    const response = await protectedMcp(request);
    if (response.status === 401) log('mcp.401', { hadToken: hasToken, wwwAuthenticate: response.headers.get('www-authenticate') });
    return response;
  }
  if (path.startsWith('/auth/') || path.startsWith('/.well-known/')) {
    const response = await auth.handler(request);
    log('auth', { method: request.method, path, status: response.status, location: redactLocation(response.headers.get('location')), query: authQuerySummary(url) });
    return response;
  }
  if (path === '/sign-in') return signInPage();
  if (path === '/consent') return consentPage();
  if (path.startsWith('/clients/')) {
    const doc = cimdDocument(path.slice('/clients/'.length));
    return doc ? Response.json(doc, { headers: { 'cache-control': 'max-age=60' } }) : new Response('not found', { status: 404 });
  }
  const run = path.match(/^\/console\/runs\/([^/]+)(\/decide)?$/);
  if (run && request.method === 'GET' && !run[2]) return consolePage(run[1]);
  if (run && request.method === 'POST' && run[2]) {
    const form = new URLSearchParams(await request.text());
    const ok = decide(run[1], form.get('d') === 'approve');
    log('console.decide', { taskId: run[1], decision: form.get('d'), ok });
    return page('Run', ok ? '<p>Saved. Claude sees the result at its next poll.</p>' : '<p>The run does not wait for an approval.</p>');
  }
  if (path === '/healthz') return new Response('ok');
  return new Response('not found', { status: 404 });
}

// Keep the parameter names and drop the values that are secrets.
function authQuerySummary(url) {
  if (!url.search) return undefined;
  const out = {};
  for (const [k, v] of url.searchParams) {
    out[k] = ['code', 'code_verifier', 'sig', 'state', 'code_challenge'].includes(k) ? '(redacted)' : v;
  }
  return out;
}

function redactLocation(location) {
  if (!location) return undefined;
  try {
    const u = new URL(location, publicUrl);
    return `${u.origin}${u.pathname}?${Object.entries(authQuerySummary(u) ?? {}).map(([k, v]) => `${k}=${v}`).join('&')}`;
  } catch {
    return '(unparsed)';
  }
}

// --- node:http glue ---------------------------------------------------------

const httpServer = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    // tailscale serve ends TLS and sends plain HTTP here. The public URL names the origin.
    const request = new Request(new URL(req.url, publicUrl), {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    });
    const response = await route(request);
    const outHeaders = {};
    response.headers.forEach((v, k) => {
      if (k !== 'set-cookie') outHeaders[k] = v;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) outHeaders['set-cookie'] = cookies;
    res.writeHead(response.status, outHeaders);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    log('http.error', { message: error.message });
    res.writeHead(500).end();
  }
});

httpServer.listen(port, '127.0.0.1', () => {
  log('listen', { address: `http://127.0.0.1:${port}`, publicUrl, mcp: mcpResource, issuer: `${publicUrl}/auth`, legacy, testCimd, quickRunMs });
  console.log(`[trial] sign-in: ${email}`);
  if (!passwordFromEnv) console.log(`[trial] password (generated for this process): ${password}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    httpServer.close();
    mcpHandler.close().finally(() => process.exit(0));
  });
}
