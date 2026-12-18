import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { chromium } from 'playwright-core';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workerProxy } from '../src/index.js';

const run = promisify(execFile);
const WORKER_DIR = fileURLToPath(new URL('../worker/', import.meta.url));
const WORKER = `${WORKER_DIR}worker.mjs`;
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };

/** Waits until the health of a container is `status`, or until the time limit. Returns the last health. */
async function waitForHealth(container: string, status: string, limitMs: number): Promise<{ Status: string; Log: { ExitCode: number; Output: string }[] }> {
  const started = Date.now();
  for (;;) {
    const { stdout } = await run('docker', ['inspect', '-f', '{{json .State.Health}}', container]);
    const health = JSON.parse(stdout) as { Status: string; Log: { ExitCode: number; Output: string }[] };
    if (health.Status === status || Date.now() - started > limitMs) return health;
    await new Promise((done) => setTimeout(done, 500));
  }
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** The features of the last `--disable-features` switch of a browser. Chromium uses only that switch. */
async function lastDisabledFeatures(browser: Browser): Promise<string[]> {
  const page = await browser.newPage();
  try {
    await page.goto('chrome://version');
    const switches = (await page.textContent('#command_line'))!.split(' ').filter((arg) => arg.startsWith('--disable-features='));
    return switches.at(-1)!.slice('--disable-features='.length).split(',');
  } finally {
    await page.close();
  }
}

/** Connects until the worker answers, or until the time limit. */
async function connect(url: string, secret: string | null, limitMs = 60_000): Promise<Browser> {
  const started = Date.now();
  for (;;) {
    try {
      return await chromium.connect(url, { timeout: 10_000, ...(secret === null ? {} : { headers: { Authorization: `Bearer ${secret}` } }) });
    } catch (error) {
      if (secret === null || Date.now() - started > limitMs) throw error;
      await new Promise((done) => setTimeout(done, 300));
    }
  }
}

describe('the version of the worker image', () => {
  it('installs the playwright-core version of the package, and only the full Chromium of that version', () => {
    const version = pkg.dependencies['playwright-core'];
    const dockerfile = readFileSync(`${WORKER_DIR}Dockerfile`, 'utf8');
    expect(dockerfile.match(/playwright-core@\S+/g)).toEqual([`playwright-core@${version}`]);
    // The installed playwright-core installs the Chromium, so the two versions agree (#762).
    expect(dockerfile).toContain('./node_modules/.bin/playwright-core install --with-deps --no-shell chromium');
  });
});

describe('the worker process', () => {
  it('refuses to start without a valid secret, and prints no secret', async () => {
    const short = 'ab'.repeat(16);
    const result = await run(process.execPath, [WORKER], { env: { ZELKOVA_BROWSER_WORKER_SECRET: short } }).catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect((result as { code: number }).code).toBe(2);
    expect((result as { stderr: string }).stderr).toContain('ZELKOVA_BROWSER_WORKER_SECRET must hold 32 random bytes as hex');
    expect(`${result.stdout}${result.stderr}`).not.toContain(short);
  });
});

// The worker runs on this computer with the Chromium of playwright-core. Without that
// Chromium, run this command at the root of the repository:
// `pnpm --filter @zelkovajs/adapter-browser exec playwright-core install chromium`.
describe.skipIf(!existsSync(chromium.executablePath()))('the gate and the filter proxy, on a local worker', () => {
  const secret = randomBytes(32).toString('hex');
  let worker: ChildProcess;
  let output = '';
  let url: string;
  let proxyServer: string;
  let browser: Browser;
  let allowed: Server;
  let blocked: Server;
  const origin = (server: Server): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  beforeAll(async () => {
    const [port, proxyPort, serverPort] = [await freePort(), await freePort(), await freePort()];
    url = `ws://127.0.0.1:${port}/`;
    proxyServer = `http://127.0.0.1:${proxyPort}`;
    worker = spawn(process.execPath, [WORKER], {
      env: {
        ...process.env,
        ZELKOVA_BROWSER_WORKER_SECRET: secret,
        ZELKOVA_WORKER_HOST: '127.0.0.1',
        ZELKOVA_WORKER_PORT: String(port),
        ZELKOVA_WORKER_PROXY_PORT: String(proxyPort),
        ZELKOVA_WORKER_SERVER_PORT: String(serverPort),
      },
    });
    worker.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()));
    worker.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString()));
    browser = await connect(url, secret);
    const site = (text: string): Promise<Server> =>
      new Promise((done) => {
        const server = createServer((_req, res) => res.end(text));
        server.listen(0, '127.0.0.1', () => done(server));
      });
    allowed = await site('the allowed site');
    blocked = await site('the other site');
  }, 90_000);

  afterAll(async () => {
    await browser?.close();
    allowed?.close();
    blocked?.close();
    if (worker !== undefined && worker.exitCode === null) {
      const ended = new Promise((done) => worker.once('exit', done));
      worker.kill('SIGTERM');
      await ended;
    }
  });

  it('gives a browser to a client with the secret, and refuses a client without it or with a wrong one', async () => {
    expect(browser.version()).toMatch(/^\d+\./);
    await expect(connect(url, null)).rejects.toThrow(/401/);
    await expect(connect(url, randomBytes(32).toString('hex'), 0)).rejects.toThrow(/401/);
  });

  it('answers each plain HTTP request with 404, also GET /json', async () => {
    expect((await fetch(url.replace('ws:', 'http:'))).status).toBe(404);
    expect((await fetch(`${url.replace('ws:', 'http:')}json`)).status).toBe(404);
  });

  it('passes on the requests to an allowed origin, and blocks each other origin with 403', async () => {
    const context = await browser.newContext({ proxy: workerProxy([origin(allowed)], secret, proxyServer) });
    try {
      const page = await context.newPage();
      const good = await page.goto(origin(allowed));
      expect(good?.status()).toBe(200);
      expect(await page.textContent('body')).toBe('the allowed site');
      const bad = await page.goto(origin(blocked));
      expect(bad?.status()).toBe(403);
      expect(await page.textContent('body')).not.toContain('the other site');
    } finally {
      await context.close();
    }
  });

  it('refuses a list of origins without the right password', async () => {
    // A plain HTTP proxy request, so the answer of the proxy itself is visible.
    const ask = (proxy: { username: string; password: string }): Promise<number> =>
      new Promise((done, fail) => {
        const target = origin(allowed);
        const { port } = new URL(proxyServer);
        const credentials = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
        const req = request({ host: '127.0.0.1', port, path: `${target}/`, headers: { host: new URL(target).host, 'proxy-authorization': `Basic ${credentials}` } }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        });
        req.on('error', fail);
        req.end();
      });
    expect(await ask(workerProxy([origin(allowed)], secret, proxyServer))).toBe(200);
    expect(await ask(workerProxy([origin(allowed)], 'ff'.repeat(32), proxyServer))).toBe(407);
  });

  it('closes the browser connection soon after the site drops a reply (#636)', async () => {
    // The site promises 1000 bytes, sends 100 and then destroys its socket.
    const dropping = createServer((req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write('x'.repeat(100));
      setTimeout(() => req.socket.destroy(), 100);
    });
    await new Promise<void>((done) => dropping.listen(0, '127.0.0.1', done));
    try {
      const target = origin(dropping);
      const proxy = workerProxy([target], secret, proxyServer);
      const credentials = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
      const started = Date.now();
      const closed = await new Promise<{ complete: boolean }>((done, fail) => {
        const req = request({ host: '127.0.0.1', port: new URL(proxyServer).port, path: `${target}/`, headers: { host: new URL(target).host, 'proxy-authorization': `Basic ${credentials}` } }, (res) => {
          res.resume();
          res.on('error', () => {});
          res.on('close', () => done({ complete: res.complete }));
        });
        req.on('error', fail);
        req.setTimeout(3_000, () => fail(new Error('The proxy kept the browser connection open.')));
        req.end();
      });
      expect(closed.complete).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      dropping.close();
    }
  });

  it('checks the list of origins for a CONNECT request too, as HTTPS and WebSocket traffic uses', async () => {
    const connectTo = (target: string, proxy: { username: string; password: string }): Promise<string> =>
      new Promise((done, fail) => {
        const socket = netConnect(Number(new URL(proxyServer).port), '127.0.0.1', () => {
          const credentials = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
          socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${credentials}\r\n\r\n`);
        });
        socket.once('data', (chunk) => {
          done(chunk.toString().split('\r\n')[0]!);
          socket.destroy();
        });
        socket.on('error', fail);
      });
    const allowedHost = new URL(origin(allowed)).host;
    const blockedHost = new URL(origin(blocked)).host;
    expect(await connectTo(allowedHost, workerProxy([origin(allowed)], secret, proxyServer))).toMatch(/ 200 /);
    expect(await connectTo(blockedHost, workerProxy([origin(allowed)], secret, proxyServer))).toMatch(/ 403 /);
    expect(await connectTo(allowedHost, workerProxy([origin(allowed)], 'ff'.repeat(32), proxyServer))).toMatch(/ 407 /);
  });

  it('prints no secret', () => {
    expect(output).toContain('The browser worker is ready');
    expect(output).not.toContain(secret);
  });
});

// The Chromium wrapper of the image adds the last `--disable-features` switch (#751). Its
// list must hold each feature that playwright-core turns off, and `AcceptCHFrame`.
describe.skipIf(!existsSync(chromium.executablePath()))('the Chromium wrapper of the image', () => {
  it('turns off AcceptCHFrame and each feature that playwright-core turns off', async () => {
    const script = readFileSync(`${WORKER_DIR}chrome-wrapper.sh`, 'utf8');
    const wrapperList = /^exec "\$0\.real" "\$@" --disable-features=(\S+)$/m.exec(script)![1]!.split(',');
    const browser = await chromium.launch({ channel: 'chromium', headless: true });
    try {
      const playwrightList = await lastDisabledFeatures(browser);
      expect(playwrightList.length).toBeGreaterThan(0);
      expect(wrapperList).toEqual(expect.arrayContaining([...playwrightList, 'AcceptCHFrame']));
    } finally {
      await browser.close();
    }
  });
});

// Acceptance test 24 of SPECS.md, section "Browser connections". The test builds the
// image, so it needs Docker and a download of about 600 MB. Set
// ZELKOVA_TEST_DOCKER=1 to run it.
describe.skipIf(process.env['ZELKOVA_TEST_DOCKER'] !== '1')('the worker image', () => {
  const secret = randomBytes(32).toString('hex');
  const name = `zelkova-test-worker-${randomBytes(4).toString('hex')}`;
  const image = `${name}:test`;
  let url: string;

  beforeAll(async () => {
    await run('docker', ['build', '-q', '-t', image, WORKER_DIR], { maxBuffer: 16 * 1024 * 1024 });
    // The test publishes the port on 127.0.0.1 only, so this computer can reach it. It
    // gives no `--init`, because the image starts its own init process (#763). The
    // seccomp profile of the worker directory lets Chromium use its sandbox (#765).
    const args = ['-e', 'ZELKOVA_BROWSER_WORKER_SECRET', '-p', '127.0.0.1::3000', '--security-opt', `seccomp=${WORKER_DIR}seccomp.json`];
    await run('docker', ['run', '-d', '--rm', '--name', name, ...args, image], {
      env: { ...process.env, ZELKOVA_BROWSER_WORKER_SECRET: secret },
    });
    const { stdout } = await run('docker', ['port', name, '3000/tcp']);
    url = `ws://${stdout.trim().split('\n')[0]}/`;
  }, 600_000);

  afterAll(async () => {
    await run('docker', ['rm', '-f', name]).catch(() => {});
    await run('docker', ['image', 'rm', image]).catch(() => {});
  }, 60_000);

  // This test runs before each test that opens a browser.
  it('becomes healthy with a check that holds no secret and starts no browser (#764)', async () => {
    const health = await waitForHealth(name, 'healthy', 90_000);
    expect(health.Status).toBe('healthy');
    const { stdout: check } = await run('docker', ['inspect', '-f', '{{json .Config.Healthcheck.Test}}', image]);
    expect(check).not.toMatch(/SECRET|Authorization|Bearer/);
    const { stdout: processes } = await run('docker', ['exec', name, 'sh', '-c', 'cat /proc/[0-9]*/comm']);
    expect(processes).not.toMatch(/chrom/i);
  }, 120_000);

  it('becomes unhealthy when the gate does not answer (#764)', async () => {
    // The container runs `sleep` in place of the worker, so no gate listens. The short
    // times of the check only make the test fast. The check itself comes from the image.
    const stuck = `${name}-stuck`;
    try {
      await run('docker', ['run', '-d', '--rm', '--name', stuck, '--health-interval', '1s', '--health-start-period', '1ms', '--health-retries', '2', image, 'sleep', '120']);
      const health = await waitForHealth(stuck, 'unhealthy', 60_000);
      expect(health.Status).toBe('unhealthy');
      expect(health.Log.at(-1)!.ExitCode).toBe(1);
    } finally {
      await run('docker', ['rm', '-f', stuck]).catch(() => {});
    }
  }, 120_000);

  it('acceptance 24: a connect without the secret fails with 401, and a connect with it gets a browser', async () => {
    const browser = await connect(url, secret);
    try {
      await expect(connect(url, null)).rejects.toThrow(/401/);
      expect(browser.version()).toMatch(/^\d+\./);
    } finally {
      await browser.close();
    }
  }, 120_000);

  it('gives WebRTC no path around the proxy, and prints no secret', async () => {
    const browser = await connect(url, secret);
    try {
      const page = await browser.newPage();
      // The page code is a string, because the tests have no DOM types.
      const candidates = await page.evaluate(`(async () => {
        const connection = new RTCPeerConnection();
        connection.createDataChannel('probe');
        const found = [];
        connection.onicecandidate = (event) => {
          if (event.candidate !== null && event.candidate.candidate !== '') found.push(event.candidate.candidate);
        };
        await connection.setLocalDescription(await connection.createOffer());
        await new Promise((done) => setTimeout(done, 2000));
        connection.close();
        return found;
      })()`);
      expect(candidates).toEqual([]);
    } finally {
      await browser.close();
    }
    const { stdout, stderr } = await run('docker', ['logs', name]);
    expect(stdout).toContain('The browser worker is ready');
    expect(`${stdout}${stderr}`).not.toContain(secret);
  }, 120_000);
  it('starts Chromium through the wrapper, with AcceptCHFrame off (#751)', async () => {
    const browser = await connect(url, secret);
    try {
      expect(await lastDisabledFeatures(browser)).toEqual(expect.arrayContaining(['AcceptCHFrame', 'HttpsUpgrades']));
    } finally {
      await browser.close();
    }
  }, 120_000);

  it('runs Chromium with its sandbox when the container has the seccomp profile (#765)', async () => {
    const browser = await connect(url, secret);
    try {
      const page = await browser.newPage();
      await page.goto('chrome://version');
      expect(await page.textContent('#command_line')).not.toContain('--no-sandbox');
      await page.goto('chrome://sandbox');
      expect(await page.textContent('body')).toContain('You are adequately sandboxed.');
      const { stdout: commands } = await run('docker', ['exec', name, 'sh', '-c', 'cat /proc/[0-9]*/cmdline | tr "\\0" " "']);
      expect(commands).toContain('chrome.real');
      expect(commands).not.toContain('--no-sandbox');
    } finally {
      await browser.close();
    }
    const { stdout } = await run('docker', ['logs', name]);
    expect(stdout).toContain('Chromium runs with its sandbox.');
  }, 120_000);

  it('runs Chromium as pwuser and the gate as a different user, and pwuser cannot read the secret (#765)', async () => {
    const browser = await connect(url, secret);
    try {
      await browser.newPage();
      // Each line is `<real user ID> <command line>` of one process.
      const owners = 'for p in /proc/[0-9]*; do echo "$(awk \'/^Uid:/ { print $2 }\' $p/status) $(tr "\\0" " " < $p/cmdline)"; done';
      const { stdout: lines } = await run('docker', ['exec', name, 'sh', '-c', owners]);
      const users = (command: RegExp): Set<string> => {
        const found = lines.split('\n').map((line) => /^(\d+) (.*)$/.exec(line)).filter((match) => match !== null && command.test(match[2]!));
        return new Set(found.map((match) => match![1]!));
      };
      expect(users(/^\S*chrome\.real /)).toEqual(new Set(['1001']));
      expect(users(/^\S*node .* run-server /)).toEqual(new Set(['1001']));
      expect(users(/^node \/opt\/zelkova-worker\/worker\.mjs /)).toEqual(new Set(['1002']));
      // The shell runs as pwuser, without the variable that docker exec gives it.
      const script = 'for p in /proc/[0-9]*; do cat $p/environ $p/cmdline 2>/dev/null; done | tr "\\0" "\\n"';
      const { stdout: seen } = await run('docker', ['exec', '-u', 'pwuser', name, 'env', '-u', 'ZELKOVA_BROWSER_WORKER_SECRET', 'sh', '-c', script], {
        maxBuffer: 16 * 1024 * 1024,
      });
      expect(seen).toContain('PLAYWRIGHT_BROWSERS_PATH');
      expect(seen).not.toContain(secret);
    } finally {
      await browser.close();
    }
  }, 120_000);

  it('stops in a container without the seccomp profile, or without root, unless the variable permits the start (#820)', async () => {
    const options = { env: { ...process.env, ZELKOVA_BROWSER_WORKER_SECRET: secret } };
    const plain = `${name}-plain`;
    // `docker run` without `-d` returns the exit code and the output of the worker.
    const stopped = async (args: string[]): Promise<{ code?: number; stdout: string; stderr: string }> => run('docker', ['run', '--rm', '--name', plain, '-e', 'ZELKOVA_BROWSER_WORKER_SECRET', ...args, image], options)
        .catch((error: unknown) => error as { code: number; stdout: string; stderr: string });
    const profile = ['--security-opt', `seccomp=${WORKER_DIR}seccomp.json`];
    const allow = ['-e', 'ZELKOVA_WORKER_ALLOW_NO_SANDBOX=1'];
    try {
      const noProfile = await stopped([]);
      expect(noProfile.code).toBe(2);
      expect(noProfile.stderr).toContain('Chromium cannot run with its sandbox, because the container refuses a user namespace.');
      expect(noProfile.stderr).toContain('seccomp.json');
      expect(noProfile.stderr).toContain('ZELKOVA_WORKER_ALLOW_NO_SANDBOX');
      expect(noProfile.stdout).not.toContain('The browser worker is ready');
      const noRoot = await stopped(['--user', 'pwuser', ...profile]);
      expect(noRoot.code).toBe(2);
      expect(noRoot.stderr).toContain('Chromium cannot run with its sandbox, because the worker does not start as root.');

      // With the variable, a worker without root starts with one user.
      await run('docker', ['run', '-d', '--rm', '--name', plain, '-e', 'ZELKOVA_BROWSER_WORKER_SECRET', '--user', 'pwuser', ...profile, ...allow, image], options);
      expect((await waitForHealth(plain, 'healthy', 90_000)).Status).toBe('healthy');
      expect((await run('docker', ['logs', plain])).stdout).toContain('Warning: Chromium runs without its sandbox, because the worker does not start as root.');
      await run('docker', ['rm', '-f', plain]);

      await run('docker', ['run', '-d', '--rm', '--name', plain, '-e', 'ZELKOVA_BROWSER_WORKER_SECRET', ...allow, '-p', '127.0.0.1::3000', image], options);
      expect((await waitForHealth(plain, 'healthy', 90_000)).Status).toBe('healthy');
      const { stdout } = await run('docker', ['logs', plain]);
      expect(stdout).toContain('Warning: Chromium runs without its sandbox');
      // Chromium still starts, with `--no-sandbox`.
      const { stdout: address } = await run('docker', ['port', plain, '3000/tcp']);
      const browser = await connect(`ws://${address.trim().split('\n')[0]}/`, secret);
      try {
        const page = await browser.newPage();
        await page.goto('chrome://version');
        expect(await page.textContent('#command_line')).toContain('--no-sandbox');
      } finally {
        await browser.close();
      }
    } finally {
      await run('docker', ['rm', '-f', plain]).catch(() => {});
    }
  }, 180_000);

  it('starts tini as PID 1, and tini collects an ended orphan process (#763)', async () => {
    const { stdout: init } = await run('docker', ['exec', name, 'cat', '/proc/1/comm']);
    expect(init.trim()).toBe('tini');
    // The inner shell ends at once. Its `sleep` then has no parent, and goes to PID 1.
    // Without an init process, it stays as a zombie after it ends.
    await run('docker', ['exec', name, 'sh', '-c', 'sh -c "sleep 1 &"']);
    await new Promise((done) => setTimeout(done, 3000));
    const { stdout: zombies } = await run('docker', ['exec', name, 'sh', '-c', 'grep -l "^State:.*Z" /proc/[0-9]*/status || true']);
    expect(zombies.trim()).toBe('');
  }, 60_000);

  // This test stops the container, so it is the last test of the image.
  it('stops at SIGTERM with an open browser, before docker stop sends SIGKILL (#763)', async () => {
    const browser = await connect(url, secret);
    await browser.newPage();
    const disconnected = new Promise((done) => browser.once('disconnected', done));
    const started = Date.now();
    await run('docker', ['stop', '-t', '30', name]);
    expect(Date.now() - started).toBeLessThan(20_000);
    await disconnected;
  }, 120_000);
});
