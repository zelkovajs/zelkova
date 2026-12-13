// The checks of trial 0010. They run inside a container of `compose.yaml`.
// TRIAL_MODE selects the place of the container and the expected result of each check:
//
//   direct           a probe in the office network itself, with no Tailscale
//   no-tailscale     the operator container with no route to the office
//   kernel           the operator container beside tailscaled in kernel mode
//   userspace        the operator container beside tailscaled in userspace mode
//   local-userspace  tailscaled in userspace mode in the office network, with no login
//
// Each check prints one PASS, FAIL or INFO line. The last line is the result.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import pg from 'pg';

import { socksConnect, socksStream } from './socks.mjs';

const run = promisify(execFile);

const MODES = ['direct', 'no-tailscale', 'kernel', 'userspace', 'local-userspace'];
const mode = process.env.TRIAL_MODE;
if (!MODES.includes(mode)) {
  console.error(`Set TRIAL_MODE to one of: ${MODES.join(', ')}`);
  process.exit(2);
}

const FILES = '10.210.0.10';
const DB = '10.210.0.20';
const DB_PORT = 15432;
const TIMEOUT_MS = 5000;
const SOCKS = process.env.TRIAL_SOCKS5 ?? 'socks5://localhost:1055';
const filesPassword = process.env.TRIAL_FILES_PASSWORD;
const dbPassword = process.env.TRIAL_DB_PASSWORD;
const basic = `Basic ${Buffer.from(`trial:${filesPassword}`).toString('base64')}`;

let failed = 0;

function line(kind, id, text, detail) {
  console.log(`${kind} check ${id}: ${text}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}

/**
 * Runs one check. `expect` maps each mode to 'reach' or 'refused'. A mode with no
 * entry skips the check. The check function throws when it cannot reach the target.
 */
async function check(id, text, expect, fn) {
  const wanted = expect[mode];
  if (wanted === undefined) return;
  const started = Date.now();
  let result;
  try {
    result = { reached: true, detail: await fn() };
  } catch (error) {
    // fetch throws "fetch failed" and keeps the reason in `cause`.
    const message = error?.message === 'fetch failed' ? error.cause?.message : error?.message;
    result = { reached: false, detail: String(message ?? error) };
  }
  const ms = Date.now() - started;
  const ok = (wanted === 'reach') === result.reached;
  if (!ok) failed += 1;
  const outcome = result.reached ? 'reached' : 'refused';
  line(ok ? 'PASS' : 'FAIL', id, `${text}: expected ${wanted === 'reach' ? 'reached' : 'refused'}, got ${outcome}`, {
    ms,
    detail: result.detail,
  });
}

async function webdavGet(port) {
  const response = await fetch(`http://${FILES}:${port}/hello.txt`, {
    headers: { authorization: basic },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await response.text();
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
  return body.trim();
}

async function webdavList() {
  const response = await fetch(`http://${FILES}:8080/contracts/`, {
    method: 'PROPFIND',
    headers: { authorization: basic, depth: '1' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await response.text();
  if (response.status !== 207) throw new Error(`HTTP ${response.status}`);
  const names = [...body.matchAll(/<d:href>([^<]+)<\/d:href>/gi)].map((match) => match[1]);
  return names;
}

/** Runs webdavGet in a child process with a changed environment. */
async function webdavGetInChild(env) {
  const code = `
    const r = await fetch('http://${FILES}:8080/hello.txt', {
      headers: { authorization: ${JSON.stringify(basic)} },
      signal: AbortSignal.timeout(${TIMEOUT_MS}),
    });
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    console.log((await r.text()).trim());`;
  try {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', code], {
      env,
      timeout: TIMEOUT_MS * 2,
    });
    return stdout.trim();
  } catch (error) {
    const last = String(error.stderr ?? error.message)
      .split('\n')
      .filter((text) => /Error|refused|timeout|abort/i.test(text))
      .pop();
    throw new Error(last ?? 'the child failed', { cause: error });
  }
}

async function pgQuery(stream) {
  const client = new pg.Client({
    host: DB,
    port: DB_PORT,
    user: 'trial',
    database: 'office',
    password: dbPassword,
    connectionTimeoutMillis: TIMEOUT_MS,
    ...(stream ? { stream } : {}),
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const { rows } = await client.query('select current_database() as db, inet_server_addr()::text as server');
    return rows[0];
  } finally {
    await client.end().catch(() => {});
  }
}

console.log(`INFO mode: ${mode}`);

if (mode === 'kernel' || mode === 'userspace') {
  // The route of the kernel shows which interface carries the traffic to the office.
  const route = await run('ip', ['route', 'get', FILES]).then(
    ({ stdout }) => stdout.trim(),
    (error) => `no route: ${String(error.stderr ?? error.message).trim()}`,
  );
  line('INFO', 'route', `ip route get ${FILES}`, route);
}

await check(
  'route',
  `the kernel sends ${FILES} through tailscale0`,
  { kernel: 'reach' },
  async () => {
    const { stdout } = await run('ip', ['route', 'get', FILES]);
    if (!/dev tailscale0/.test(stdout)) throw new Error(stdout.trim());
    return stdout.trim();
  },
);

await check(
  'smb',
  'smbclient reads hello.txt over SMB 3',
  { direct: 'reach', 'no-tailscale': 'refused', kernel: 'reach' },
  async () => {
    const { stdout } = await run(
      'smbclient',
      [`//${FILES}/office`, '-U', `trial%${filesPassword}`, '-m', 'SMB3', '-t', String(TIMEOUT_MS / 1000), '-c', 'get hello.txt -'],
      { timeout: TIMEOUT_MS * 2 },
    );
    if (!stdout.includes('hello from the office NAS')) throw new Error('hello.txt not in the output');
    return stdout.split('\n')[0];
  },
);

await check(
  'smb-socks',
  'a TCP connection to port 445 through the SOCKS5 server of tailscaled',
  { userspace: 'reach', 'local-userspace': 'reach' },
  async () => {
    const socket = await socksConnect(SOCKS, FILES, 445, TIMEOUT_MS);
    socket.destroy();
    return 'connected';
  },
);

await check(
  'webdav-get',
  'fetch reads hello.txt over WebDAV on port 8080',
  { direct: 'reach', 'no-tailscale': 'refused', kernel: 'reach', userspace: 'reach', 'local-userspace': 'reach' },
  () => webdavGet(8080),
);

await check(
  'webdav-list',
  'fetch lists contracts/ with PROPFIND',
  { direct: 'reach', 'no-tailscale': 'refused', kernel: 'reach', userspace: 'reach', 'local-userspace': 'reach' },
  () => webdavList(),
);

const withoutEnvProxy = { ...process.env };
delete withoutEnvProxy.NODE_USE_ENV_PROXY;
await check(
  'webdav-no-env-proxy',
  'fetch with HTTP_PROXY set but no NODE_USE_ENV_PROXY',
  { userspace: 'refused' },
  () => webdavGetInChild(withoutEnvProxy),
);

await check(
  'webdav-bad-proxy',
  'fetch with NODE_USE_ENV_PROXY=1 and HTTP_PROXY at a closed port (fetch obeys the proxy)',
  { userspace: 'refused', 'local-userspace': 'refused' },
  () => {
    // Node.js reads http_proxy before HTTP_PROXY, so the child gets no lower-case name.
    const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9' };
    delete env.http_proxy;
    return webdavGetInChild(env);
  },
);

await check(
  'pg',
  'pg connects with no proxy',
  { direct: 'reach', 'no-tailscale': 'refused', kernel: 'reach', userspace: 'refused' },
  () => pgQuery(),
);

await check(
  'pg-socks',
  'pg connects with the SOCKS5 stream of socks.mjs',
  { userspace: 'reach', 'local-userspace': 'reach' },
  () => pgQuery(socksStream(SOCKS)),
);

await check(
  'acl',
  'fetch reads hello.txt on port 8081, which the ACL does not allow',
  { direct: 'reach', 'no-tailscale': 'refused', kernel: 'refused', userspace: 'refused' },
  () => webdavGet(8081),
);

console.log(failed === 0 ? 'RESULT: all checks passed' : `RESULT: ${failed} checks failed`);
process.exit(failed === 0 ? 0 : 1);
