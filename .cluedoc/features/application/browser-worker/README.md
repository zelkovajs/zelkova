---
title: Browser worker
sources:
  - packages/adapter-browser/worker/  # the container definition and the worker process
  - packages/adapter-browser/src/index.ts  # the proxy credentials of a browser context
  - packages/core/src/browser-worker.ts  # the startup checks of the worker settings
  - packages/cli/src/browser-worker.ts  # the local worker of zelkova dev
  - packages/create-zelkova/template/compose.yaml  # the example deployment
  - docs/decisions/0008-browser-worker-and-login-view.md  # the trial behind the gate, the proxy and the image
  - docs/site/guides/deploy.md  # section "8. Run a browser worker", for users
  - SPECS.md  # section "Browser connections", parts 4 and 6
---

# Browser worker

```mermaid
flowchart LR
    subgraph net["Private network, no published port"]
        instance["Instance with a browser adapter"]
        subgraph worker["Browser worker container"]
            gate["Gate on port 3000, user gate: secret check, fixed launch options"]
            server["Playwright run-server on 127.0.0.1, user pwuser"]
            chromium["Chromium, user pwuser, sandbox, channel chromium, WebRTC policy, wrapper with AcceptCHFrame off"]
            proxy["Filter proxy on 127.0.0.1:3128"]
        end
    end
    db["PostgreSQL, on a second private network with the instance"]
    site["Allowed website"]

    instance -->|"WebSocket, Bearer secret"| gate
    gate --> server --> chromium
    chromium -->|"each request, with the list of origins"| proxy
    proxy -->|"allowed host and port only"| site
    instance --> db
```

## Abstract

The browser worker is the container in which each [browser adapter](../../../terms/adapter/database-adapter/browser-adapter/README.md) runs Chromium. One process in it runs a gate, Playwright `run-server` and a filter proxy. The core starts only when an application with a browser adapter has a worker URL. `zelkova dev` starts a local worker in Docker.

## Introduction

A browser adapter must not run Chromium in the process of the [instance](../../../terms/instance/README.md). A crash of Chromium would then end the instance, and a page could reach the network of the instance. Decision record 0008 tried the parts of the worker on the official Playwright image. This paper states how the worker, its settings and the local worker of the dev command fit together.

## Related Work

- [Application and command line](../README.md) — the parent paper: the startup steps and the dev command.
- [Access management](../../access-management/README.md) — binds each browser adapter to the worker at step 6.
- [Adapter kit](../../adapter-kit/README.md) — holds the mark of a browser adapter class that the step 2 check reads.

## Description

### The worker process

`worker/worker.mjs` runs three parts, and it prints no secret:

| Part | Listens on | Does |
| --- | --- | --- |
| Gate | `0.0.0.0:3000` | Passes on only a WebSocket upgrade with `Authorization: Bearer <secret>`. Each other upgrade gets `401`, and each plain request gets `404`. It removes the client headers for the browser, the launch options and a client proxy, and it sets its own |
| `run-server` | `127.0.0.1:3001` | Launches one Chromium for each connection. It runs without `--unsafe`, so a client cannot give Chromium arguments |
| Filter proxy | `127.0.0.1:3128` | Passes on a request only to a host and a port on the list of the context. The user name is the list as base64url JSON. The password is an HMAC-SHA256 of the user name with the secret. If the browser closes its connection before the end of a reply, the proxy closes its connection to the site (#629). If the site closes its connection before the end of a reply, the proxy closes its connection to the browser (#636) |

The gate sets the channel `chromium`. The full Chromium then reads the policy file of the image, which sets the WebRTC policy `disable_non_proxied_udp`. The headless shell does not read a policy file. A test showed that a page then finds no ICE candidate.

The image replaces the Chromium program with `chrome-wrapper.sh`, and it moves the real program to `<path>.real` (#751). The wrapper adds a last `--disable-features` switch with `AcceptCHFrame` and each feature that playwright-core turns off. Without it, each Google page times out: Google sends an ACCEPT_CH frame in the TLS handshake, and the restarted request never passes the proxy authentication. The gate cannot set the switch, because `run-server` without `--unsafe` drops `args`. Chromium uses only the last `--disable-features` switch, so the wrapper list holds the Playwright list too. Keep the wrapper when the base image or the launch path changes.

The [adapter](../../../terms/adapter/README.md) sets the user agent of each context to the text of a normal Chrome, with the major version from `browser.version()` (#758). Headless Chromium sends `HeadlessChrome`, and YouTube Studio refuses it with an "unsupported browser" page.

The worker removes the secret from its environment before it starts `run-server`. At SIGTERM it closes the stdin of `run-server`, because `run-server` ignores SIGTERM after its first browser. The close of stdin closes each browser and ends the server.

### The users and the Chromium sandbox

The image has no `USER`, so the worker starts as root (#765). It starts `run-server` as `pwuser` (uid 1001), with `HOME=/home/pwuser`. Then it becomes the user `gate` (uid 1002), before it listens. `tini` stays root. A Chromium process runs as `pwuser`, so it cannot read the worker secret. The gate cannot send a signal to `pwuser`, so the stop closes stdin and sends no signal. Only the worker at `/opt/zelkova-worker/worker.mjs` changes its user. A local worker keeps its user, also when it runs as root.

Chromium runs with its sandbox only in a container that allows a user namespace. The default seccomp profile of Docker refuses one. `worker/seccomp.json` is the default profile of `moby/profiles` with one more rule that allows `clone` and `unshare`. So each process in the container can make a user namespace, and the other namespaces that the user namespace owns. That is more kernel surface than the default profile allows. At its start, the worker runs `unshare --user --map-root-user chroot / true` as `pwuser`, because the sandbox also calls `chroot`. A container without `CAP_SYS_CHROOT` fails that check. If the check fails, the worker stops with the exit code 2, and its message names the profile and `ZELKOVA_WORKER_ALLOW_NO_SANDBOX` (#820). With that variable set to `1`, the worker writes a warning and starts. It gives `run-server` `ZELKOVA_CHROMIUM_SANDBOX=1` or `0`. `run-server` drops `chromiumSandbox`, so playwright-core always adds `--no-sandbox`. With `1`, `chrome-wrapper.sh` removes that switch. The setuid sandbox of Chromium is not a choice: it needs `CAP_SYS_ADMIN` for its namespaces. `zelkova dev` and `compose.yaml` give the container the profile. A worker of the image that does not start as root has no sandbox, so it stops in the same way. With the variable, it keeps one user and no sandbox. A worker outside the image makes no check.

The worker gives `run-server` a pipe as its stdin, and `run-server` ends when that pipe closes. So if a signal ends the worker, `run-server` ends too. Before `run-server` listens, a preload of the worker ends it at that close (#626). A parent with an IPC channel, such as the test worker, can end without a signal to the worker. The channel then disconnects, and the worker stops as at SIGTERM. A container has no IPC channel (#621).

`workerProxy(origins, secret)` of the package gives the `proxy` option of a browser context. The adapter of #410 uses it.

### The image and the version rule

The image starts from `node:24-trixie-slim`. It installs `playwright-core` 1.65.1. That `playwright-core` installs only the full Chromium of its version, with its system libraries and the fonts of the Playwright image (#762). The image holds no headless shell, no Firefox and no WebKit, and it is about half the size of the Playwright image. A test checks that the installed version equals the `playwright-core` dependency of the package. A client of a different minor version gets `428`. The image supports `linux/amd64` and `linux/arm64`, and the release workflow tests it on both (#772).

The image starts `tini -s` as its entrypoint, so `tini` is PID 1 (#763). It collects each ended Chromium process and sends each signal to the worker. So a container needs no `docker run --init`. At SIGTERM, the worker closes the stdin of `run-server`, and `run-server` closes each browser.

The image has a `HEALTHCHECK` (#764). Every 5 seconds, `node -e` sends a plain GET to the gate and expects `404`. The gate listens only after `run-server` listens, so `healthy` means that the worker accepts connections. The check holds no secret, and the gate opens no browser for a plain request. A wildcard `ZELKOVA_WORKER_HOST` becomes `127.0.0.1` for the check.

### The settings

| Setting | Step | Rule |
| --- | --- | --- |
| `browser.workerUrl` | 1 | A `ws` or `wss` URL. A `ws` URL of a host that is not a loopback host gives one warning in the log (#821), and the instance still starts |
| `ZELKOVA_BROWSER_WORKER_SECRET` | 1 | Needed with `browser.workerUrl`; 32 bytes as hex. `zelkova check` applies the rule only when it reads the bootstrap variables |
| A browser adapter and no `browser.workerUrl` | 2 | Each such adapter is a problem that names the setting. The start exits with the code 2 |

The gate has no TLS, so a `ws:` URL sends the worker secret and each session in clear text. The warning states this. A loopback host is `localhost`, a name that ends in `.localhost`, an address in `127.0.0.0/8` or `::1`. For a network that other hosts share, a proxy ends TLS in front of the gate, and the URL is a `wss:` URL.

The step 2 check reads the mark of `markBrowserAdapter` on the adapter class. `@BrowserAdapter` of #410 sets the mark.

### The local worker of the dev command

```
 zelkova dev
 1. setup              the dev key, the migrations, the owner invitation
 2. worker?            package.json lists @zelkovajs/adapter-browser,
                       the configuration has no browser.workerUrl,
                       and the module of the entry has a browser adapter
 3. secret             a new one in .zelkova/browser-worker.secret, mode 0600
 4. docker build       the worker/ directory of the installed package
 5. docker run         port 127.0.0.1:<free port>:3000, the secret in the environment,
                       the seccomp profile of the package
 6. wait               for the ready line of the worker
 7. application        ZELKOVA__BROWSER__WORKER_URL and the secret in its environment
 8. end                SIGTERM to docker run, so the container stops and goes away
```

The dev command compiles the source and reads the module of the entry, as `zelkova check` does. It applies the rule of the startup step 2 check, so a module without a browser adapter needs no Docker (#633). If the read fails, the command starts no worker and prints the error. Without Docker, the command stops with a message that names Docker.

A different process can take the free port before Docker publishes it. Docker then fails with `port is already allocated` or `address already in use`. The dev command removes the container and goes back to step 5 on a new free port. It tries three ports. After the third failure, it gives the Docker error (#654).

### A deployment

`compose.yaml` of a new project has two networks. The instance and PostgreSQL share `private`. The instance and the worker share `browser`, so the worker cannot reach PostgreSQL (#820). The network `browser` is not `internal`, because the worker must reach the websites. Only the instance publishes a port, on `127.0.0.1`. The worker service has the seccomp profile of the package. The worker service starts only with the profile `browser`, because the template has no browser adapter. The instance waits until the worker is healthy. That dependency has `required: false`, so Compose skips it without the profile (#764).

### Tests

- A local worker with the Chromium of `playwright-core` checks the gate, the `404` answers, the filter proxy and the output.
- An adapter test cancels a download with no length. It checks that the site sees its connection close within 2 seconds (#629).
- A worker test has a site that drops a reply after 100 bytes. It checks that the client sees its proxy connection close within 2 seconds (#636).
- A wrapper test compares the list of `chrome-wrapper.sh` with the `--disable-features` list of playwright-core (#751).
- The image test builds the image and checks acceptance test 24, the WebRTC policy and the `AcceptCHFrame` switch of the browser from the gate. It also checks that `tini` collects an ended orphan process, and that `docker stop` ends the worker with an open browser before SIGKILL. It checks that the container becomes `healthy` with no browser process, and that a container without the gate becomes `unhealthy` (#764). It checks that Chromium runs with its sandbox and as `pwuser`. It checks that the gate runs as a different user. It checks that `pwuser` cannot read the secret (#765). A container without the profile, or without root, stops with the exit code 2. With `ZELKOVA_WORKER_ALLOW_NO_SANDBOX=1`, it runs Chromium without its sandbox and writes a warning (#820). It needs Docker, so it runs only with `ZELKOVA_TEST_DOCKER=1`. The `Pack` job of `.github/workflows/release.yml` sets that variable and runs the image test before the pack (#761). The job `Test the browser worker image on arm64` runs the same image test on an `ubuntu-24.04-arm` runner, and `Stage on npm` needs it (#772).
- A CLI test replaces `docker` with a fake command. It checks the start, the secret, the seccomp profile, the URL for the application and the stop. It also checks that a module without a browser adapter starts no worker.
- A create-zelkova test reads `compose.yaml` with `docker compose config`.

## Conclusion

The worker keeps Chromium out of the instance, and its gate and proxy keep the pages away from the network of the instance. Read the [parent paper](../README.md) for the startup steps, and decision record 0008 for the trial behind each part.
