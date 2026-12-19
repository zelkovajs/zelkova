# 0010. Tailscale in the operator's containers and beside an office NAS

- Issue: #610
- Date: 2026-12-10
- Status: decided. The local checks passed on 2026-12-10. The manual run on a test
  tailnet passed on 2026-12-11, with two findings. Step 9 of the manual run did not
  run. The part "The manual run" below states the result.

## Question

WHITEPAPER.md, section "Who runs what", states that in arrangement A Zelkova reaches
the systems in the office through the organization's tailnet. An always-on office
device is the subnet router, and each Zelkova instance joins as a tagged device.
Milestone 6 must confirm this in a trial before the first deployment.

1. **Container mode.** Kernel mode or userspace mode inside the operator's container.
2. **Traffic through userspace mode.** How each adapter reaches a host on the tailnet.
3. **Sidecar or image.** Tailscale as a sidecar container, or inside the application
   image.
4. **Access control.** A tagged auth key, the ACL rules and key expiry.
5. **The office NAS.** How an adapter reads it, and the device that is the subnet
   router.
6. **Arrangement B.** The remote maintenance path to an office server.

The user decided on 2026-12-10 that the trial uses a stand-in office on a test tailnet.
The user has no NAS yet.

## Result

| Question | Result |
| --- | --- |
| 1. Container mode | **Kernel mode where the platform gives `/dev/net/tun` and `NET_ADMIN`; userspace mode elsewhere.** Kernel mode needs no change in an adapter. The manual run confirmed both modes. |
| 2. Traffic through userspace mode | **`fetch` through the HTTP proxy with `NODE_USE_ENV_PROXY=1`. `pg` through the SOCKS5 proxy with its `stream` option.** Both passed against the real proxies of tailscaled 1.104.7, locally and on the tailnet. No SMB mount is possible in userspace mode. |
| 3. Sidecar or image | **A sidecar** in the network namespace of the application container. The Zelkova image does not change. |
| 4. Access control | **One tag for the Zelkova instances, and one grant for each host and port.** Tagged devices have no key expiry by default. The manual run confirmed the ACL and the expiry. The ACL limits a device only if the policy has no rule that allows all traffic. |
| 5. The office NAS | **An SMB mount on a host in kernel mode, or a database on the NAS.** WebDAV does not work through `adapter-http`. The subnet router is an always-on device that the operator supplies. Each point about a real NAS stays open. |
| 6. Arrangement B | **Tailscale SSH to the office server, with a `check` rule for the operator's staff.** Not checked: step 9 of the manual run did not run. |
| The manual run on a tailnet | **Passed on 2026-12-11**, steps 5 to 8. Step 9 did not run. The part "The manual run" states two findings. |

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `tailscale/tailscale` image | v1.104.7 | BSD-3-Clause |
| `pg` | 8.23.1, the version of `@zelkovajs/adapter-postgres` | MIT |
| Node.js | v24.24.0 in the `node:24-alpine` image | MIT |
| Samba | 4.21.9 in Alpine Linux 3.22 (the stand-in NAS only) | GPL-3.0 |
| rclone | 1.69.3 in Alpine Linux 3.22 (the stand-in NAS only) | MIT |
| PostgreSQL | 17 in `postgres:17-alpine` (the stand-in database only) | PostgreSQL |
| Docker | 29.10.1, with Compose v5.8.1 | |

Samba and rclone run only in the stand-in NAS. Zelkova does not ship them.

## The trial

The trial is in `trials/0010-tailscale/`. `README.md` states each service, the local
checks and each step of the manual run.

- `compose.yaml` makes a closed network `office` with `internal: true`. In it, `files`
  serves one share over SMB and WebDAV, and `office-db` is a PostgreSQL database.
- `router` is the subnet router of `10.210.0.0/24`, in kernel mode.
- `operator-ts` and `operator` are one Zelkova instance in kernel mode: tailscaled as
  a sidecar, and the application container in the namespace of the sidecar.
- `operator-us-ts` and `operator-us` are the same pair in userspace mode.
- `checks.mjs` runs in the application container. `TRIAL_MODE` selects the expected
  result of each check.
- `socks.mjs` gives `pg` a stream through a SOCKS5 proxy.
- `local-checks.sh` runs the checks that need no tailnet.

The trial had no tailnet. No container logged in to Tailscale. In local check 5,
tailscaled is in the office network only, so it has no route to Tailscale.

## Evidence

`sh local-checks.sh` gave `RESULT: all local checks passed` on 2026-12-10. These are
the lines, with the lines of Docker cut:

```text
PASS local 1: compose.yaml is valid with each profile
PASS local 2: the office network is internal, and no service publishes a port
--- 3: checks.mjs in the office network (TRIAL_MODE=direct)
INFO mode: direct
PASS check smb: smbclient reads hello.txt over SMB 3: expected reached, got reached {"ms":90,"detail":"hello from the office NAS"}
PASS check webdav-get: fetch reads hello.txt over WebDAV on port 8080: expected reached, got reached {"ms":100,"detail":"hello from the office NAS"}
PASS check webdav-list: fetch lists contracts/ with PROPFIND: expected reached, got reached {"ms":14,"detail":["/contracts/","/contracts/c-001.txt"]}
PASS check pg: pg connects with no proxy: expected reached, got reached {"ms":79,"detail":{"db":"office","server":"10.210.0.20/32"}}
PASS check acl: fetch reads hello.txt on port 8081, which the ACL does not allow: expected reached, got reached {"ms":14,"detail":"hello from the office NAS"}
RESULT: all checks passed
PASS local 3: the stand-in NAS serves SMB, WebDAV and PostgreSQL
--- 4: checks.mjs in the operator network with no Tailscale (TRIAL_MODE=no-tailscale)
INFO mode: no-tailscale
PASS check smb: smbclient reads hello.txt over SMB 3: expected refused, got refused {"ms":5106,"detail":"Command failed: smbclient //10.210.0.10/office -U trial%trial-files-only -m SMB3 -t 5 -c get hello.txt -\ndo_connect: Connection to 10.210.0.10 failed (Error NT_STATUS_IO_TIMEOUT)\n"}
PASS check webdav-get: fetch reads hello.txt over WebDAV on port 8080: expected refused, got refused {"ms":5002,"detail":"The operation was aborted due to timeout"}
PASS check webdav-list: fetch lists contracts/ with PROPFIND: expected refused, got refused {"ms":5001,"detail":"The operation was aborted due to timeout"}
PASS check pg: pg connects with no proxy: expected refused, got refused {"ms":5004,"detail":"timeout expired"}
PASS check acl: fetch reads hello.txt on port 8081, which the ACL does not allow: expected refused, got refused {"ms":5001,"detail":"The operation was aborted due to timeout"}
RESULT: all checks passed
PASS local 4: the operator container cannot reach the office without Tailscale
--- 5: checks.mjs beside tailscaled in userspace mode, with no login (TRIAL_MODE=local-userspace)
INFO mode: local-userspace
PASS check smb-socks: a TCP connection to port 445 through the SOCKS5 server of tailscaled: expected reached, got reached {"ms":13,"detail":"connected"}
PASS check webdav-get: fetch reads hello.txt over WebDAV on port 8080: expected reached, got reached {"ms":39,"detail":"hello from the office NAS"}
PASS check webdav-list: fetch lists contracts/ with PROPFIND: expected reached, got reached {"ms":8,"detail":["/contracts/","/contracts/c-001.txt"]}
PASS check webdav-bad-proxy: fetch with NODE_USE_ENV_PROXY=1 and HTTP_PROXY at a closed port (fetch obeys the proxy): expected refused, got refused {"ms":181,"detail":"    code: 'ECONNREFUSED',"}
PASS check pg-socks: pg connects with the SOCKS5 stream of socks.mjs: expected reached, got reached {"ms":52,"detail":{"db":"office","server":"10.210.0.20/32"}}
RESULT: all checks passed
PASS local 5: fetch and pg reach the office through the proxies of tailscaled
--- 5: the state of tailscaled (it has no login)
Logged out.
--- 6: a kernel SMB mount
PASS local 6a: a mount with no added capability fails
PASS local 6b: a mount with CAP_SYS_ADMIN reads hello.txt
RESULT: all local checks passed
```

## Question 1: container mode

**Kernel mode.** tailscaled makes the device `tailscale0`, and the kernel routes each
tailnet address and each accepted subnet route to it. Each program in the network
namespace reaches the office with no proxy. The container needs `/dev/net/tun` and
the capability `NET_ADMIN`. `compose.yaml` gives both to `router` and `operator-ts`
only. On Linux, `--accept-routes` is off by default, so the operator sets it.

**Userspace mode.** tailscaled needs no TUN device and no added capability. The
Tailscale documents name Heroku and Google Cloud Run as such platforms. A program
reaches the tailnet only through the SOCKS5 proxy or the HTTP proxy of tailscaled.
The image `tailscale/tailscale` uses userspace mode by default (`TS_USERSPACE`).

**The choice.** Use kernel mode when the platform allows it: a VM, a Docker host or a
Kubernetes node that allows `NET_ADMIN`. Use userspace mode only on a platform with no
TUN device. Question 2 states what userspace mode costs.

What the trial showed:

- Local check 5: tailscaled 1.104.7 in userspace mode ran with no TUN device and no
  added capability. Its SOCKS5 proxy and its HTTP proxy connected to the office hosts.
- Manual check B showed the route through `tailscale0` in kernel mode. SMB, WebDAV
  and PostgreSQL worked with no proxy.
- Manual check C showed userspace mode through the subnet router.

## Question 2: traffic through userspace mode

Each adapter that reaches the office needs its own proxy path:

| Adapter | Client | Path in userspace mode | Result |
| --- | --- | --- | --- |
| `adapter-http` | the global `fetch` of Node.js | `HTTP_PROXY` or `HTTPS_PROXY` at the HTTP proxy, with `NODE_USE_ENV_PROXY=1` | **Pass** locally and in manual check C on the tailnet. |
| `adapter-postgres` | `pg` 8.23.1 | the `stream` option of `pg`, with a SOCKS5 stream | **Pass** locally and in manual check C, with `socks.mjs`. Needs a change in the package. |
| `FileSystemAdapter` on an SMB mount | the kernel | none | **Not possible.** A kernel mount cannot use a proxy. |
| `adapter-browser` | Chromium in the browser worker container, through the filter proxy of the worker | none now: the filter proxy dials each site directly | **Not tested.** See the text below the table. |
| Cloud services, such as a model or Google Drive | various | not on the tailnet | They need no tailnet. |

**`adapter-browser`.** The browser worker is a separate container. Its filter proxy
opens each connection with a plain `connect` (`packages/adapter-browser/worker/worker.mjs`).
So a sidecar beside the application container does not carry the traffic of the
worker. For an office web app on the tailnet, the worker needs its own path:

- In kernel mode, the worker shares the namespace of a sidecar, or gets its own
  sidecar.
- In userspace mode, the filter proxy needs an upstream SOCKS5 or HTTP proxy. It has
  none now.

WHITEPAPER.md, milestone 7, already names this point as open, under "Websites without
an API". The trial did not test a
browser worker.

**`fetch`.** Without `NODE_USE_ENV_PROXY=1`, `fetch` ignores `HTTP_PROXY`. Decision
0006 found the same for `HTTPS_PROXY`. Check `webdav-bad-proxy` points `HTTP_PROXY`
at a closed port, and `fetch` then fails. So `fetch` obeys the variable, and the
passed checks went through the proxy of tailscaled. Node.js reads `http_proxy` before
`HTTP_PROXY`. An empty `http_proxy` turns the proxy off.

**One proxy for all `fetch` calls.** `NODE_USE_ENV_PROXY=1` applies to each `fetch` of
the process, so the model calls and the key service calls also go through tailscaled.
In local check 5, tailscaled had no login, and its proxies still connected to a local
address. So tailscaled sends an address that is not on the tailnet to the normal
network. The manual run does not test a cloud address. `NO_PROXY` can keep a host off
the proxy.

**`pg`.** `pg` has no proxy support. Its `stream` option takes a function that gives a
socket. `pg` calls `connect(port, host)` on it and waits for `connect`. `socks.mjs`
does the SOCKS5 handshake in that `connect`. The `pg-socks` check read the database
through the SOCKS5 proxy of tailscaled. The trial did not test TLS on that stream.
`pg` sends TLS over the given stream with `tls.connect({ socket })`.

The cancel of a statement in `adapter-postgres` opens a second `pg.Client` with the
same configuration. So a `stream` in that configuration also covers the cancel.

**SMB.** `smbclient` has no SOCKS5 support. The `smb-socks` check connected to port
445 through the SOCKS5 proxy, but no SMB client of Zelkova uses that path. In
userspace mode, Zelkova reads the NAS only over WebDAV or a database. Question 5
states both.

## Question 3: sidecar or image

**A sidecar.** tailscaled runs in its own container from `tailscale/tailscale`. The
application container shares its network namespace: `network_mode: service:<sidecar>`
in Compose, or one Kubernetes pod.

- The Zelkova image does not change. Tailscale gets updates on its own schedule.
- In kernel mode, only the sidecar has `NET_ADMIN` and the TUN device. The
  application container gets no added capability.
- In userspace mode, the proxies listen on `localhost` of the shared namespace.

A platform with one container for each service, for example Heroku, has no sidecar.
There, the application image must hold tailscaled in userspace mode. The trial did
not build such an image.

**State.** Without `TS_STATE_DIR`, each restart of the sidecar makes a new device in
the tailnet. That device needs the auth key again. Two ways fit a deployment:

- A state volume for each instance, and a one-off auth key at the first start. The
  device then keeps its name and its approval.
- An ephemeral device at each start, with a reusable auth key or an OAuth client. An
  auth key expires after 90 days at most, and new devices then cannot join. An OAuth
  client makes new auth keys with the Tailscale API.

The trial uses ephemeral devices with no state. It does not decide between the two
ways. The part "Open questions" states it.

**Startup order.** The application can start before the sidecar has its routes. In
kernel mode, a failed `open` of `adapter-postgres` for `unreachable` or
`connect_timeout` keeps the pool, and the next call connects again. In userspace mode,
the SOCKS5 stream must give each failure a socket error code, for example
`ECONNREFUSED`, `EHOSTUNREACH` or `ETIMEDOUT`. Otherwise `toPostgresError` gives
`internal`, and `open` ends the pool. `socks.mjs` gives these codes. The trial did not
test an adapter at startup.

## Question 4: access control

The organization owns the tailnet (WHITEPAPER.md, arrangement A). Its policy holds
these entries:

- A tag for the Zelkova instances, for example `tag:zelkova`. `autogroup:admin` owns
  it, so the invited operator's staff can make auth keys for it.
- A tag for the office device, for example `tag:office-router`.
- One grant for each office host and port that an adapter uses. The trial allows 445
  and 8080 on the file server, and 15432 on the database.
- No grant from the office to `tag:zelkova`. Zelkova needs no inbound connection from
  the tailnet.

```json
{
  "tagOwners": {
    "tag:zelkova": ["autogroup:admin"],
    "tag:office-router": ["autogroup:admin"]
  },
  "grants": [
    { "src": ["tag:zelkova"], "dst": ["<nas address>/32"], "ip": ["tcp:445"] },
    { "src": ["tag:zelkova"], "dst": ["<database address>/32"], "ip": ["tcp:5432"] }
  ],
  "autoApprovers": { "routes": { "<office subnet>": ["tag:office-router"] } }
}
```

**The auth key.** The key carries the tag, so the device belongs to the tag and not to
a person. A person who leaves the organization then does not take the device away. A key
expires after 1 to 90 days. A device that joined with it stays authorized after the key
expires.

**Key expiry.** The Tailscale documents state that a tagged device has key expiry
disabled by default. Step 5 of the manual run confirmed it from the containers. The
router and both operators had their tags and no key expiry.

**The subnet route.** An administrator approves the route in the admin console, or
`autoApprovers` approves it for the router tag. The trial uses the console, as the user
asked.

The manual run of milestone 6 (#618) on 2026-12-11 tried `autoApprovers`. The policy
held the entry for the route and the router tag before the router started. The router
joined with an ephemeral auth key that had the tag and was not reusable.
It advertised the route, but the route stayed unapproved for more than 20 s. The user
approved it by hand. No run found the cause.

**The ACL check.** The file server also serves WebDAV on 8081. The grants do not allow
that port. Check `acl` expects a refusal in kernel mode and in userspace mode. In the
manual run, the check first failed in both modes, because the policy still had the
default rule that allows all traffic. After the user removed that rule, the check
passed in both modes. Finding 1 below states the result.

## Question 5: the office NAS

| Way | Kernel mode | Userspace mode | What Zelkova needs |
| --- | --- | --- | --- |
| An SMB or NFS mount and `FileSystemAdapter` | On the host, or in a container with `CAP_SYS_ADMIN` | Not possible | Nothing new. The deployment makes the mount. |
| WebDAV through `adapter-http` | Does not work | Does not work | A WebDAV storage adapter, in a later issue |
| A database on the NAS and `adapter-postgres` | Works as it is | Needs the SOCKS5 stream | A proxy setting in `adapter-postgres`, in a later issue |

**An SMB mount.** Local check 6 showed that a mount in a container fails with no
added capability. It worked with `CAP_SYS_ADMIN`, `DAC_READ_SEARCH` and an unconfined
AppArmor profile. A container platform seldom gives that. So the mount belongs on the
host, a VM with Tailscale in kernel mode. The container then gets the mount as a
volume. Each host needs its own mount, and the specification states none of this.

**WebDAV through `adapter-http`.** `adapter-http` is a database adapter for JSON APIs.
It allows only `GET`, `POST`, `PUT`, `PATCH` and `DELETE`, sends
`accept: application/json`, and parses only JSON. WebDAV lists a folder with
`PROPFIND` and gives XML. A file read gives bytes. So `adapter-http` cannot read a
WebDAV share. The checks `webdav-get` and `webdav-list` showed that `fetch` reads a
WebDAV share through the HTTP proxy. A storage adapter for WebDAV on `fetch` works in
both modes.

**The subnet router.** The office needs one always-on device that runs Tailscale:

- **A small Linux device that the operator supplies.** It runs Tailscale in kernel
  mode and carries Tailscale SSH for maintenance. This is the stand-in of the trial.
- **The Tailscale package of the NAS.** The Tailscale documents state that the
  Synology package uses a hybrid mode. It can advertise routes but cannot accept
  them, and it cannot run Tailscale SSH. The trial did not test a NAS package.

Proposal: the operator supplies the device. It does not depend on the NAS vendor.

**Open for the first real customer.** Only a real NAS can show these points:

- the behaviour of the Tailscale package of the NAS, and its updates;
- the users, groups and share permissions of the NAS for the Zelkova account;
- the SMB versions and the signing that the NAS needs;
- WebDAV on the NAS: HTTPS with a self-signed certificate, and its folder listing;
- a NAS that sleeps, and the time of the first read after that;
- the speed of a large file through a DERP relay, when no direct path exists.

## Question 6: arrangement B

In arrangement B, Zelkova runs on an office server and reaches its data on the office
network. It needs no tailnet path to its data. The tailnet carries only the
maintenance path of the operator.

- The office server joins the organization's tailnet in kernel mode, as a tagged
  device, for example `tag:zelkova-server`.
- The organization invites the operator's staff, as WHITEPAPER.md states.
- An `ssh` rule lets the staff log in with Tailscale SSH. The action `check` asks a
  person to sign in again before a session.
- Tailscale SSH also needs a grant to port 22. A grant to the HTTPS port of Zelkova
  lets the staff open the console.
- The office server needs no open port toward the internet.

The Tailscale documents state that Tailscale SSH runs on Linux and macOS. It does not
run on a Synology or QNAP NAS. The router container of the trial runs it with `--ssh`.
Step 9 of the manual run checks the path from a person's device. It did not run,
because the user had no second device in the tailnet. So no check covers this path.

## The manual run

The user and Claude Code ran steps 1 to 8 of `README.md` on 2026-12-11. The run used
a Linux computer with Docker Compose 5.8.1 and `tailscale/tailscale:v1.104.7`. The
user did the steps in the admin console and started the Tailscale containers with the
keys. Claude Code ran each check with placeholder keys and `--no-deps`, so no check
started a Tailscale container again. The output below shows each tailnet address as
`100.x.x.x`.

| Step | What it checks | Result |
| --- | --- | --- |
| 1 | The local checks | **Pass**: `RESULT: all local checks passed` |
| 5 | Both devices join with their tags, with no key expiry. | **Pass** from the containers: the router has `tag:zelkova-trial-router`, both operators have `tag:zelkova-trial`, and no device has a key expiry. |
| 6 (check A) | Before the approval, the operator container reaches nothing in the office. | **Pass**: 5 of 5 refused |
| 7 (check B) | Kernel mode: the route goes through `tailscale0`. SMB, WebDAV and PostgreSQL work. Port 8081 is refused. | **Pass** after the change of the policy. Finding 1 states the first result. |
| 7 (check B), after `tailscale down` | Nothing works with tailscaled down. | **Did not run.** Finding 2 states the reason. |
| 8 (check C) | Userspace mode: `fetch` works only with `NODE_USE_ENV_PROXY=1`. `pg` works only through the SOCKS5 stream. Port 8081 is refused. | **Pass** after the change of the policy. Finding 1 states the first result. |
| 9 (optional) | Tailscale SSH from a person's device to the office device, with a `check` rule. | **Did not run.** The user had no second device in the tailnet. |

After the run, the user removed the trial devices, revoked both auth keys and removed
the entries of the policy. Claude Code removed each container, network, volume and
image of the trial.

### Finding 1: the default rule that allows all traffic

The first run of checks B and C failed only check `acl`. Both operators reached port
8081. The tailnet policy still had the default rule that allows all traffic. The user
removed that rule. Then checks B and C passed, and check `acl` got no answer from port
8081 in both modes.

So a tailnet of a customer must not keep that rule. With it, the grants do not limit
`tag:zelkova`, and an instance reaches each port of each office host.

### Finding 2: the sidecar exits when tailscaled leaves the running state

`tailscale down` in `operator-ts` made the container exit with code 1. The log shows
this line:

```text
boot: tailscaled left running state (now in state "Stopped"), exiting
```

The ephemeral device then logged out. The `operator` container had no network
namespace to join, so the check after `tailscale down` could not run. Check A and
local check 4 already show that the operator container reaches nothing without
Tailscale. The README now leaves out `tailscale down`.

For arrangement A, the sidecar exits when tailscaled leaves the running state, and
the instance then loses its network. `examples/deployment/arrangement-a/compose.yaml`
sets `restart: unless-stopped` on both services and keeps the state in a volume. So
Docker starts the sidecar again with its stored login. The `app` container does not
restart, and it can stay in the old network namespace of the sidecar. Then a person
restarts `app` too. The trial did not check the instance after such a restart.

### What the run did not check

- Tailscale SSH to the office device: step 9 did not run.
- A state volume for the sidecar: the trial uses ephemeral devices.
- `autoApprovers`: an administrator approved the route in the admin console. A later
  run saw no automatic approval, as "The subnet route" above states.
- A cloud address through the proxy of tailscaled on the tailnet.
- A `5xx` status from tailscaled. In userspace mode, `fetch` got no answer for port
  8081, and it stopped at its timeout of 5 seconds.
- Each point about a real NAS, as question 5 lists them.

### Evidence of the manual run

Check A:

```text
INFO mode: no-tailscale
PASS check smb: smbclient reads hello.txt over SMB 3: expected refused, got refused {"ms":5050,"detail":"Command failed: smbclient //10.210.0.10/office -U trial%trial-files-only -m SMB3 -t 5 -c get hello.txt -\ndo_connect: Connection to 10.210.0.10 failed (Error NT_STATUS_IO_TIMEOUT)\n"}
PASS check webdav-get: fetch reads hello.txt over WebDAV on port 8080: expected refused, got refused {"ms":5003,"detail":"The operation was aborted due to timeout"}
PASS check webdav-list: fetch lists contracts/ with PROPFIND: expected refused, got refused {"ms":5001,"detail":"The operation was aborted due to timeout"}
PASS check pg: pg connects with no proxy: expected refused, got refused {"ms":5006,"detail":"timeout expired"}
PASS check acl: fetch reads hello.txt on port 8081, which the ACL does not allow: expected refused, got refused {"ms":5000,"detail":"The operation was aborted due to timeout"}
RESULT: all checks passed
```

Check B, the first run, with the rule that allows all traffic:

```text
INFO mode: kernel
INFO check route: ip route get 10.210.0.10 "10.210.0.10 dev tailscale0 table 52 src 100.x.x.x uid 0 \n    cache"
PASS check route: the kernel sends 10.210.0.10 through tailscale0: expected reached, got reached {"ms":1,"detail":"10.210.0.10 dev tailscale0 table 52 src 100.x.x.x uid 0 \n    cache"}
PASS check smb: smbclient reads hello.txt over SMB 3: expected reached, got reached {"ms":1058,"detail":"hello from the office NAS"}
PASS check webdav-get: fetch reads hello.txt over WebDAV on port 8080: expected reached, got reached {"ms":233,"detail":"hello from the office NAS"}
PASS check webdav-list: fetch lists contracts/ with PROPFIND: expected reached, got reached {"ms":148,"detail":["/contracts/","/contracts/c-001.txt"]}
PASS check pg: pg connects with no proxy: expected reached, got reached {"ms":519,"detail":{"db":"office","server":"10.210.0.20/32"}}
FAIL check acl: fetch reads hello.txt on port 8081, which the ACL does not allow: expected refused, got reached {"ms":161,"detail":"hello from the office NAS"}
RESULT: 1 checks failed
```

Check B, after the change of the policy:

```text
INFO mode: kernel
INFO check route: ip route get 10.210.0.10 "10.210.0.10 dev tailscale0 table 52 src 100.x.x.x uid 0 \n    cache"
PASS check route: the kernel sends 10.210.0.10 through tailscale0: expected reached, got reached {"ms":2,"detail":"10.210.0.10 dev tailscale0 table 52 src 100.x.x.x uid 0 \n    cache"}
PASS check smb: smbclient reads hello.txt over SMB 3: expected reached, got reached {"ms":1013,"detail":"hello from the office NAS"}
PASS check webdav-get: fetch reads hello.txt over WebDAV on port 8080: expected reached, got reached {"ms":243,"detail":"hello from the office NAS"}
PASS check webdav-list: fetch lists contracts/ with PROPFIND: expected reached, got reached {"ms":151,"detail":["/contracts/","/contracts/c-001.txt"]}
PASS check pg: pg connects with no proxy: expected reached, got reached {"ms":488,"detail":{"db":"office","server":"10.210.0.20/32"}}
PASS check acl: fetch reads hello.txt on port 8081, which the ACL does not allow: expected refused, got refused {"ms":5001,"detail":"The operation was aborted due to timeout"}
RESULT: all checks passed
```

Check C, the first run, with the rule that allows all traffic:

```text
INFO mode: userspace
INFO check route: ip route get 10.210.0.10 "10.210.0.10 via 172.21.0.1 dev eth0 src 172.21.0.3 uid 0 \n    cache"
PASS check smb-socks: a TCP connection to port 445 through the SOCKS5 server of tailscaled: expected reached, got reached {"ms":146,"detail":"connected"}
PASS check webdav-get: fetch reads hello.txt over WebDAV on port 8080: expected reached, got reached {"ms":162,"detail":"hello from the office NAS"}
PASS check webdav-list: fetch lists contracts/ with PROPFIND: expected reached, got reached {"ms":147,"detail":["/contracts/","/contracts/c-001.txt"]}
PASS check webdav-no-env-proxy: fetch with HTTP_PROXY set but no NODE_USE_ENV_PROXY: expected refused, got refused {"ms":5035,"detail":"[DOMException [TimeoutError]: The operation was aborted due to timeout]"}
PASS check webdav-bad-proxy: fetch with NODE_USE_ENV_PROXY=1 and HTTP_PROXY at a closed port (fetch obeys the proxy): expected refused, got refused {"ms":83,"detail":"    code: 'ECONNREFUSED',"}
PASS check pg: pg connects with no proxy: expected refused, got refused {"ms":5007,"detail":"timeout expired"}
PASS check pg-socks: pg connects with the SOCKS5 stream of socks.mjs: expected reached, got reached {"ms":497,"detail":{"db":"office","server":"10.210.0.20/32"}}
FAIL check acl: fetch reads hello.txt on port 8081, which the ACL does not allow: expected refused, got reached {"ms":148,"detail":"hello from the office NAS"}
RESULT: 1 checks failed
```

Check C, after the change of the policy:

```text
INFO mode: userspace
INFO check route: ip route get 10.210.0.10 "10.210.0.10 via 172.21.0.1 dev eth0 src 172.21.0.3 uid 0 \n    cache"
PASS check smb-socks: a TCP connection to port 445 through the SOCKS5 server of tailscaled: expected reached, got reached {"ms":76,"detail":"connected"}
PASS check webdav-get: fetch reads hello.txt over WebDAV on port 8080: expected reached, got reached {"ms":212,"detail":"hello from the office NAS"}
PASS check webdav-list: fetch lists contracts/ with PROPFIND: expected reached, got reached {"ms":156,"detail":["/contracts/","/contracts/c-001.txt"]}
PASS check webdav-no-env-proxy: fetch with HTTP_PROXY set but no NODE_USE_ENV_PROXY: expected refused, got refused {"ms":5037,"detail":"[DOMException [TimeoutError]: The operation was aborted due to timeout]"}
PASS check webdav-bad-proxy: fetch with NODE_USE_ENV_PROXY=1 and HTTP_PROXY at a closed port (fetch obeys the proxy): expected refused, got refused {"ms":79,"detail":"    code: 'ECONNREFUSED',"}
PASS check pg: pg connects with no proxy: expected refused, got refused {"ms":5003,"detail":"timeout expired"}
PASS check pg-socks: pg connects with the SOCKS5 stream of socks.mjs: expected reached, got reached {"ms":449,"detail":{"db":"office","server":"10.210.0.20/32"}}
PASS check acl: fetch reads hello.txt on port 8081, which the ACL does not allow: expected refused, got refused {"ms":5000,"detail":"The operation was aborted due to timeout"}
RESULT: all checks passed
```

## Gaps in the specification

1. **Deployment.** The specification has no part for the network path to the office in
   arrangement A. It must state the sidecar, the mode, the tags, the grants, the route
   approval and the auth key or OAuth client.
2. **Shipped adapters, PostgreSQL.** The configuration has no proxy setting. In
   userspace mode, `pg` needs a SOCKS5 stream for the pool and for the cancel client.
3. **Shipped adapters, HTTP API.** The specification states `NODE_USE_ENV_PROXY=1` only for the
   key service and 1Password. In userspace mode, `adapter-http` needs it too.
4. **Shipped adapters, file system.** The specification does not state where a NAS mount comes
   from. Question 5 shows that a container needs `CAP_SYS_ADMIN` for its own mount.
5. **Shipped adapters.** No storage adapter reads WebDAV. In userspace mode, an SMB
   share is then not reachable.
6. **Errors.** In userspace mode, `fetch` gets the answer of the proxy. A refused or
   closed path can give a `5xx` status from tailscaled, not from the API. The manual
   run shows the status, and the specification must state its error code.
7. **Instance identity.** A sidecar with no state makes a new device at each restart.
   The specification states `ZELKOVA_INSTANCE_ID` for a container deployment, but not the name
   or the state of its tailnet device.
8. **Browser connections.** The specification does not state how the browser worker reaches an
   office site on the tailnet. In userspace mode, the filter proxy needs an upstream
   proxy setting.

## Changes for later issues

- `@zelkovajs/adapter-postgres`: a proxy setting, for example
  `proxy: 'socks5://localhost:1055'`, with the stream of `socks.mjs`. Each SOCKS5
  failure keeps a socket error code, so that the adapter maps it as `unreachable` or
  `connect_timeout`.
- `@zelkovajs/adapter-browser`: an upstream proxy for the filter proxy of the worker.
  A deployment in userspace mode needs it for an office site.
- A WebDAV storage adapter on `fetch`. A later issue makes it when a customer has no
  SMB mount on a host.
- The operator guides on the documentation site: the Tailscale setup for arrangements
  A and B, from this record.

## Choices made by the agent

The user was away during the trial. The agent made these choices.

- The stand-in office uses `10.210.0.0/24`, PostgreSQL on port 15432, and WebDAV on
  8080 with a second port 8081 for the ACL check.
- The router runs in kernel mode, as on a Linux device in an office.
- The trial uses ephemeral auth keys and no state volume.
- The ACL uses the `grants` form of the policy file.
- The record proposes kernel mode, a sidecar, and an office device from the operator.

## Open questions

- **The state of the sidecar.** A state volume for each instance, or an ephemeral
  device with an OAuth client. The user decides with the first deployment.
- **The subnet router.** A device from the operator, or the Tailscale package of the
  NAS. The first real customer decides, with the points of question 5.

## Consequences

- The specification gets the gaps above in a later issue.
- `adapter-postgres` gets a proxy setting only if a deployment must use userspace
  mode.
- The manual run on 2026-12-11 met item 2 of #610. The specification and the Tailscale guide
  keep a mark on each part that the run did not check.
