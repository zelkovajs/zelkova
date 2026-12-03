// Trial 0003: a scripted client that plays the role of Claude.
//
// It starts server.mjs in test mode, then does the OAuth flow of the MCP
// authorization profile (discovery, a Client ID Metadata Document, PKCE S256,
// resource indicators) and calls the MCP endpoint with raw JSON-RPC.
//
// Run: node client.mjs
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { get } from 'node:http';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTaskSessionFromClient, resultFromTaskOutcome } from '@modelcontextprotocol/ext-tasks/client';

const port = Number(process.env.PORT ?? '8798');
const base = `http://localhost:${port}`;
const password = randomBytes(12).toString('base64url');
const PROTOCOL = '2026-07-28';
const TASKS = 'io.modelcontextprotocol/tasks';
let failures = 0;

function check(ok, name, detail) {
  if (!ok) failures += 1;
  console.log(`[client] ${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}

const server = spawn(process.execPath, ['server.mjs'], {
  cwd: import.meta.dirname,
  env: { ...process.env, PORT: String(port), PUBLIC_URL: base, TRIAL_TEST_CIMD: 'true', TRIAL_PASSWORD: password, TRIAL_QUICK_RUN_MS: '3000' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const serverLog = [];
server.stdout.on('data', (d) => serverLog.push(...String(d).split('\n').filter(Boolean)));
await new Promise((resolve) => server.stdout.once('data', resolve));

function decodeJwt(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
}

// --- OAuth: the steps of an MCP client --------------------------------------

async function discover() {
  const unauth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const challenge = unauth.headers.get('www-authenticate') ?? '';
  const prmUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
  check(unauth.status === 401 && prmUrl === `${base}/.well-known/oauth-protected-resource/mcp`, 'a request with no token gets 401 with resource_metadata', challenge);
  const prm = await (await fetch(prmUrl)).json();
  check(prm.resource === `${base}/mcp`, 'protected resource metadata names the resource', prm);
  const issuer = new URL(prm.authorization_servers[0]);
  // RFC 8414: insert the well-known path before the path of the issuer.
  const asUrl = `${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, '')}`;
  const as = await (await fetch(asUrl)).json();
  check(as.client_id_metadata_document_supported === true && as.token_endpoint_auth_methods_supported.includes('none'), 'the server metadata allows CIMD and public clients', { asUrl });
  check(!as.registration_endpoint, 'the server metadata has no registration_endpoint', as.registration_endpoint ?? null);
  check(as.code_challenge_methods_supported?.join() === 'S256', 'PKCE S256 only', as.code_challenge_methods_supported);
  return { prm, as };
}

// A browser navigation. Node fetch always sends sec-fetch-mode: cors, and Better
// Auth then answers a redirect with JSON. node:http sends no such header, so the
// server answers with a 302, as it does for a browser.
function navigate(url, cookie) {
  return new Promise((resolve, reject) => {
    get(url, { headers: cookie ? { cookie } : {} }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, headers: new Headers({ location: res.headers.location ?? '' }) });
    }).on('error', reject);
  });
}

// One authorization code flow with a session cookie, as a browser would do it.
async function authorize(as, { clientId, redirectUri, resource, scope = 'zelkova offline_access', ticked, cookie }) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(8).toString('hex');
  const url = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope, state, code_challenge: challenge, code_challenge_method: 'S256', resource })) {
    if (v !== undefined) url.searchParams.set(k, v);
  }
  const first = await navigate(url, cookie);
  let location = new URL(first.headers.get('location') ?? '', base);
  const trace = { authorize: first.status, firstPage: location.pathname };
  let session = cookie;
  if (location.pathname === '/sign-in') {
    const signIn = await fetch(`${base}/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ email: 'alice@example.com', password, oauth_query: location.search.slice(1) }),
    });
    session = signIn.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const body = await signIn.json();
    trace.signIn = signIn.status;
    location = new URL(body.url ?? '', base);
    trace.afterSignIn = location.pathname;
  }
  if (location.pathname === '/consent') {
    trace.consentQuery = [...new URLSearchParams(location.search).keys()];
    const consent = await fetch(`${base}/auth/oauth2/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: session },
      body: JSON.stringify({ accept: true, oauth_query: location.search.slice(1), zelkova_permissions: ticked }),
    });
    const body = await consent.json();
    trace.consent = consent.status;
    location = new URL(body.url ?? 'about:blank');
  }
  const code = location.searchParams.get('code');
  trace.redirect = `${location.origin}${location.pathname}`;
  trace.stateMatches = location.searchParams.get('state') === state;
  trace.iss = location.searchParams.get('iss');
  return { code, verifier, trace, session };
}

async function token(as, params) {
  const res = await fetch(as.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: await res.json() };
}

// --- MCP: raw JSON-RPC over POST /mcp ---------------------------------------

let nextId = 1;
async function rpc(accessToken, method, params = {}, { tasks = true } = {}) {
  const caps = tasks ? { extensions: { [TASKS]: {} } } : {};
  const body = {
    jsonrpc: '2.0',
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL,
        'io.modelcontextprotocol/clientInfo': { name: 'trial-client', version: '0.0.0' },
        'io.modelcontextprotocol/clientCapabilities': caps,
      },
    },
  };
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      // SEP-2243: the method, and the name, URI or task ID, also go in headers.
      'mcp-method': method,
      ...(params.name ?? params.uri ?? params.taskId ? { 'mcp-name': params.name ?? params.uri ?? params.taskId } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ...json };
}

async function poll(accessToken, taskId, until, ms = 30000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await rpc(accessToken, 'tasks/get', { taskId });
    if (until(last.result?.status)) return last;
    await new Promise((r) => setTimeout(r, 300));
  }
  return last;
}

async function interop(accessToken) {
  // SDK v2 Client speaks 2025-11-25 by default. The pin selects 2026-07-28.
  const client = new Client({ name: 'trial-ext-tasks', version: '0.0.0' }, { capabilities: { extensions: { [TASKS]: {} } }, versionNegotiation: { mode: { pin: PROTOCOL } } });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } });
  await client.connect(transport);
  check(client.getProtocolEra?.() === 'modern', 'interop: the SDK client connects on 2026-07-28', { era: client.getProtocolEra?.(), server: client.getServerCapabilities?.() });
  const framing = {
    protocolVersion: PROTOCOL,
    clientInfo: { name: 'trial-ext-tasks', version: '0.0.0' },
    clientCapabilities: { extensions: { [TASKS]: {} } },
  };
  // The raw path: ext-tasks gives the method and the framed params. This adds the
  // JSON-RPC version and ID, and sends the request.
  const rawDispatch = async (framed) => {
    const request = { jsonrpc: '2.0', id: nextId++, ...framed };
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL,
        'mcp-method': request.method,
        ...(request.params?.name ?? request.params?.taskId ? { 'mcp-name': request.params.name ?? request.params.taskId } : {}),
      },
      body: JSON.stringify(request),
    });
    const json = await res.json();
    if (process.env.TRIAL_DEBUG_INTEROP === 'true') console.log('[interop]', JSON.stringify(request).slice(0, 300), '=>', JSON.stringify(json).slice(0, 400));
    return json;
  };
  const session = createTaskSessionFromClient(client, { endpointId: 'trial', rawDispatch, v2RequestFraming: framing });
  try {
    const quick = await session.callTool('quick_report', { country: 'JP' });
    const quickResult = resultFromTaskOutcome((await quick.settle()).outcome);
    check(JSON.stringify(quickResult).includes('Quick report for JP'), 'interop: ext-tasks reads a direct result', quickResult);
    const slow = await session.callTool('slow_report', { country: 'US' });
    const slowResult = resultFromTaskOutcome((await slow.settle()).outcome);
    check(JSON.stringify(slowResult).includes('Slow report for US'), 'interop: ext-tasks follows a task to its result', slowResult);
  } catch (error) {
    check(false, 'interop: ext-tasks', { name: error.name, message: error.message, detail: String(error.cause ?? '').slice(0, 300), issues: error.issues ?? error.details });
  } finally {
    await session.close?.();
    await client.close();
  }
}

try {
  const { as } = await discover();

  // Check 2 and the part of check 3 that a script can do: a CIMD client.
  const clientId = 'https://cimd.test/clients/claude-code-copy.json';
  // Claude Code registers http://localhost/callback and uses an ephemeral port.
  const redirectUri = 'http://localhost:43117/callback';
  const flow = await authorize(as, { clientId, redirectUri, resource: `${base}/mcp`, ticked: ['workflow:monthly-report:start'] });
  console.log('[client] flow', JSON.stringify(flow.trace));
  check(flow.trace.firstPage === '/sign-in' && flow.trace.afterSignIn === '/consent', 'authorize goes to /sign-in, and sign-in with oauth_query goes on to /consent');
  check(Boolean(flow.code) && flow.trace.stateMatches && flow.trace.iss === `${base}/auth`, 'consent returns a code, the state and iss to the loopback redirect', flow.trace.redirect);
  check(serverLog.some((l) => l.includes('"cimd.fetch"') && l.includes('claude-code-copy.json')), 'the server fetched the CIMD document');
  const grantLine = serverLog.find((l) => l.includes('"grant.saved"'));
  check(Boolean(grantLine) && grantLine.includes('workflow:monthly-report:start'), 'the consent hook saved the ticked permissions as the grant scope', grantLine);

  const tokens = await token(as, { grant_type: 'authorization_code', code: flow.code, code_verifier: flow.verifier, redirect_uri: redirectUri, client_id: clientId, resource: `${base}/mcp` });
  const mcpToken = tokens.body.access_token;
  const claims = mcpToken ? decodeJwt(mcpToken) : {};
  check(tokens.status === 200 && (claims.aud === `${base}/mcp` || (Array.isArray(claims.aud) && claims.aud.includes(`${base}/mcp`))), 'the token endpoint gives a JWT for the resource /mcp', { status: tokens.status, aud: claims.aud, scope: tokens.body.scope, exp: claims.exp - claims.iat, refresh: Boolean(tokens.body.refresh_token), error: tokens.body.error });

  // A wrong code_verifier fails.
  const again = await authorize(as, { clientId, redirectUri, resource: `${base}/mcp`, cookie: flow.session });
  const badPkce = await token(as, { grant_type: 'authorization_code', code: again.code, code_verifier: randomBytes(32).toString('base64url'), redirect_uri: redirectUri, client_id: clientId, resource: `${base}/mcp` });
  check(badPkce.status === 400, 'a wrong code_verifier fails', badPkce.body.error);
  check(again.trace.firstPage !== '/sign-in', 'a second authorization with a session skips sign-in', again.trace);

  // Check 4: a token for /v1 fails on /mcp.
  const v1Flow = await authorize(as, { clientId, redirectUri, resource: `${base}/v1`, cookie: flow.session });
  const v1Tokens = await token(as, { grant_type: 'authorization_code', code: v1Flow.code, code_verifier: v1Flow.verifier, redirect_uri: redirectUri, client_id: clientId, resource: `${base}/v1` });
  const v1Claims = v1Tokens.body.access_token ? decodeJwt(v1Tokens.body.access_token) : {};
  check(v1Tokens.status === 200 && JSON.stringify(v1Claims.aud).includes(`${base}/v1`), 'the token endpoint gives a JWT for the resource /v1', { status: v1Tokens.status, aud: v1Claims.aud, error: v1Tokens.body.error });
  const v1OnMcp = await rpc(v1Tokens.body.access_token, 'tools/list');
  check(Boolean(v1Tokens.body.access_token) && v1OnMcp.status === 401, 'check 4: the /v1 token fails on /mcp', v1OnMcp.status);

  // Better Auth also serves client management endpoints to a signed-in person.
  const created = await fetch(`${base}/auth/oauth2/create-client`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, cookie: flow.session }, body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'], client_name: 'x' }) });
  const publicClient = await fetch(`${base}/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`, { headers: { cookie: flow.session } });
  console.log('[client] INFO client endpoints', JSON.stringify({ createClient: created.status, publicClient: publicClient.status, publicClientBody: (await publicClient.text()).slice(0, 200) }));

  // A client that sends no resource parameter. The MCP profile requires the
  // parameter, but the trial records what the server does without it.
  const bare = await authorize(as, { clientId, redirectUri, resource: undefined, cookie: flow.session });
  const bareTokens = await token(as, { grant_type: 'authorization_code', code: bare.code, code_verifier: bare.verifier, redirect_uri: redirectUri, client_id: clientId });
  const bareToken = bareTokens.body.access_token;
  const bareOnMcp = bareToken ? await rpc(bareToken, 'tools/list') : null;
  console.log('[client] INFO no resource parameter', JSON.stringify({ status: bareTokens.status, jwt: bareToken?.split('.').length === 3, aud: bareToken?.split('.').length === 3 ? decodeJwt(bareToken).aud : null, mcpStatus: bareOnMcp?.status ?? null, error: bareTokens.body.error }));

  // A refresh token rotates and keeps the resource.
  const refreshed = await token(as, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId, resource: `${base}/mcp` });
  check(refreshed.status === 200 && refreshed.body.refresh_token !== tokens.body.refresh_token, 'the refresh token rotates', { status: refreshed.status, error: refreshed.body.error });

  // An unregistered redirect URI fails.
  const authParams = (fields) => `${as.authorization_endpoint}?${new URLSearchParams({ response_type: 'code', scope: 'zelkova', state: 's', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', ...fields })}`;
  const badRedirect = await navigate(authParams({ client_id: clientId, redirect_uri: 'https://evil.example/cb' }), flow.session);
  const badLocation = badRedirect.headers.get('location');
  check(badLocation.includes('/auth/error?error=invalid_redirect'), 'an unregistered redirect URI goes to the error page, not to the client', badLocation);

  // A client ID on http://localhost fails (check 9).
  const local = await navigate(authParams({ client_id: `${base}/clients/trial-client.json`, redirect_uri: 'http://127.0.0.1/callback' }), flow.session);
  const localLocation = local.headers.get('location');
  check(localLocation.includes('/auth/error?error=invalid_client'), 'check 9: a client ID on http://localhost fails', localLocation);

  // Check 5: protocol 2026-07-28, stateless, one request in each POST.
  const list = await rpc(mcpToken, 'tools/list');
  check(list.status === 200 && list.result?.tools?.length === 4, 'check 5: tools/list on 2026-07-28', { status: list.status, error: list.error, resultType: list.result?.resultType });
  const old = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'old', version: '1' } } }) });
  // The legacy path of the SDK can answer with an SSE stream. Take its data line.
  const oldText = await old.text();
  const oldBody = JSON.parse(oldText.startsWith('event:') ? oldText.match(/^data: (.*)$/m)[1] : oldText);
  if (process.env.TRIAL_LEGACY === 'stateless') {
    check(old.status === 200 && oldBody.result?.protocolVersion, 'TRIAL_LEGACY=stateless: a 2025 initialize gets a result', { status: old.status, result: oldBody.result?.protocolVersion, error: oldBody.error });
  } else {
    check(old.status === 400 && oldBody.error, 'check 5: a 2025 initialize gets an error that names the supported version', { status: old.status, error: oldBody.error });
  }
  const batch = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL, 'mcp-method': 'ping' }, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]) });
  check(batch.status >= 400, 'check 5: a JSON-RPC batch fails', { status: batch.status, body: (await batch.text()).slice(0, 160) });
  const get = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${mcpToken}` } });
  check(get.status === 405, 'check 5: GET /mcp answers 405', get.status);
  const discoverRes = await rpc(mcpToken, 'server/discover');
  check(discoverRes.result?.capabilities?.extensions?.[TASKS] !== undefined, 'server/discover advertises the Tasks extension', { error: discoverRes.error, capabilities: discoverRes.result?.capabilities, versions: discoverRes.result?.supportedVersions });

  // Check 6: tasks.
  const quick = await rpc(mcpToken, 'tools/call', { name: 'quick_report', arguments: { country: 'KR' } });
  check(quick.result?.resultType === 'complete' && quick.result?.content?.[0]?.text?.includes('Quick report'), 'check 6: a quick run returns its result with no task', { resultType: quick.result?.resultType, error: quick.error });

  const noTasks = await rpc(mcpToken, 'tools/call', { name: 'quick_report', arguments: {} }, { tasks: false });
  check(noTasks.error?.code === -32021, 'a client with no Tasks extension gets -32021', noTasks.error);

  const slow = await rpc(mcpToken, 'tools/call', { name: 'slow_report', arguments: {} });
  check(slow.result?.resultType === 'task' && slow.result?.status === 'working' && typeof slow.result?.ttlMs === 'number', 'check 6: a slow run returns a task', { result: slow.result, error: slow.error });
  const slowDone = await poll(mcpToken, slow.result?.taskId, (s) => s === 'completed');
  check(slowDone.result?.status === 'completed' && slowDone.result?.result?.content?.[0]?.text?.includes('Slow report'), 'check 6: tasks/get gives the result of the task', { resultType: slowDone.result?.resultType, status: slowDone.result?.status, error: slowDone.error });

  const ask = await rpc(mcpToken, 'tools/call', { name: 'ask_month', arguments: {} });
  const askWait = await poll(mcpToken, ask.result?.taskId, (s) => s === 'input_required', 5000);
  check(askWait.result?.inputRequests?.month?.params?.mode === 'form', 'check 6: tasks/get shows input_required with a form', askWait.result?.inputRequests);
  const update = await rpc(mcpToken, 'tasks/update', { taskId: ask.result?.taskId, inputResponses: { month: { action: 'accept', content: { month: '2026-11' } } } });
  check(update.result?.resultType === 'complete' && !update.error, 'check 6: tasks/update is acknowledged', { result: update.result, error: update.error });
  const askDone = await poll(mcpToken, ask.result?.taskId, (s) => s === 'completed', 5000);
  check(askDone.result?.result?.content?.[0]?.text === 'Report for 2026-11.', 'check 6: the answer reaches the run', askDone.result?.result);

  const approval = await rpc(mcpToken, 'tools/call', { name: 'invoice_reminder', arguments: { customer: 'ACME' } });
  const approvalWait = await poll(mcpToken, approval.result?.taskId, (s) => s === 'input_required', 5000);
  const link = approvalWait.result?.inputRequests?.approval?.params?.url;
  check(approvalWait.result?.status === 'input_required' && link?.startsWith(`${base}/console/runs/`), 'the humanOnly wait shows a console link and no form', approvalWait.result?.inputRequests);
  const refused = await rpc(mcpToken, 'tasks/update', { taskId: approval.result?.taskId, inputResponses: { approval: { action: 'accept' } } });
  check(Boolean(refused.error), 'tasks/update on a humanOnly wait fails', refused.error);
  await fetch(`${link}/decide`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'd=approve' });
  const approvalDone = await poll(mcpToken, approval.result?.taskId, (s) => s === 'completed', 5000);
  check(approvalDone.result?.status === 'completed', 'after the console approval the task completes', approvalDone.result?.result);

  const cancelMe = await rpc(mcpToken, 'tools/call', { name: 'slow_report', arguments: {} });
  const cancel = await rpc(mcpToken, 'tasks/cancel', { taskId: cancelMe.result?.taskId });
  check(cancel.result?.resultType === 'complete' && !cancel.error, 'check 6: tasks/cancel is acknowledged', { result: cancel.result, error: cancel.error });
  const cancelled = await poll(mcpToken, cancelMe.result?.taskId, (s) => s === 'cancelled', 5000);
  check(cancelled.result?.status === 'cancelled', 'check 6: the task becomes cancelled', cancelled.result?.status);

  const unknown = await rpc(mcpToken, 'tasks/get', { taskId: 'run_unknown' });
  check(unknown.error?.code === -32602, 'tasks/get on an unknown task gives -32602', unknown.error);

  // The official requester: MCP SDK v2 Client with @modelcontextprotocol/ext-tasks.
  // It reads the CreateTaskResult and polls tasks/get as a real client would.
  await interop(mcpToken);
} catch (error) {
  failures += 1;
  console.log('[client] FAIL exception', error.stack);
} finally {
  server.kill('SIGTERM');
}

if (process.env.TRIAL_SHOW_SERVER_LOG === 'true') for (const line of serverLog) console.log(`[server] ${line}`);
console.log(failures === 0 ? '[client] RESULT: all checks passed' : `[client] RESULT: ${failures} checks failed`);
process.exitCode = failures === 0 ? 0 : 1;
