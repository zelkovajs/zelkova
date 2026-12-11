# Trial 0010: Tailscale in the operator's containers and beside an office NAS

This trial does the checks of issue #610. `docs/decisions/0010-tailscale.md` holds the
results.

The user has no NAS yet. So the trial uses a stand-in office on a test tailnet. Docker
on one computer runs all of it:

| Service | Network | Stands in for |
| --- | --- | --- |
| `files` | `office`, at `10.210.0.10` | the office NAS: one share over SMB (445) and WebDAV (8080 and 8081) |
| `office-db` | `office`, at `10.210.0.20` | a database on the NAS: PostgreSQL on port 15432 |
| `router` | `office`, at `10.210.0.2`, and `uplink` | the always-on office device: the Tailscale subnet router of `10.210.0.0/24` |
| `operator-ts` and `operator` | `operator` | one Zelkova instance in the operator's cloud: tailscaled in kernel mode as a sidecar, and the application container |
| `operator-us-ts` and `operator-us` | `operator` | the same pair in userspace mode, with a SOCKS5 and an HTTP proxy |
| `probe`, `operator-alone`, `mount-probe`, `local-ts` and `local-us` | `office` or `operator` | the local checks only |

`office` is a Docker network with `internal: true`. It has no route to the outside.
The `operator` containers are not in `office`. So they reach the office only through
the tailnet. No service publishes a port on the host.

These files make the trial:

- `compose.yaml` holds each service and each network.
- `files/` builds the stand-in NAS from Alpine Linux, Samba and rclone.
- `operator.Dockerfile` builds the application container: Node.js 24, `pg`,
  `smbclient` and `mount.cifs`.
- `checks.mjs` runs in the application container. `TRIAL_MODE` selects the expected
  result of each check.
- `socks.mjs` is a small SOCKS5 client. It gives `pg` a stream through the SOCKS5
  proxy of tailscaled.
- `local-checks.sh` runs the checks that need no tailnet.

The passwords in `compose.yaml` are throwaway passwords of the closed office network.
They are not secrets.

## The local checks

You need Docker with Compose v2. The checks need no tailnet, and no container logs in
to Tailscale. Run this command in this directory, `trials/0010-tailscale`:

    sh local-checks.sh

The script builds the images and starts the office. It runs the checks, and then it
removes each container, network, volume and image that it made. The last line is
`RESULT: all local checks passed`, or the number of failed checks.

| Check | What it shows |
| --- | --- |
| 1 | `compose.yaml` is valid with each profile. |
| 2 | The `office` network is internal, and no service publishes a port. |
| 3 | A probe in the office network reads SMB, WebDAV and PostgreSQL directly. |
| 4 | The operator container with no Tailscale reaches nothing in the office. |
| 5 | tailscaled in userspace mode, with no login, carries `fetch` and `pg` through its proxies. |
| 6 | A kernel SMB mount in a container fails with no added capability, and works with `CAP_SYS_ADMIN`. |

In check 5, tailscaled is in the office network only, so it cannot reach Tailscale.
Its proxies still connect to a local address. The check shows that the proxy clients
of `checks.mjs` work with the proxies of tailscaled.

## The manual run on a tailnet

You need these things:

- A Linux computer with Docker, Compose v2 and `/dev/net/tun`. Kernel mode needs the
  TUN device.
- A tailnet that you can test with, and the Admin role in it. Do not use the tailnet
  of a customer.
- A second device in the tailnet for the optional step 9, for example a laptop.

The run takes about 30 minutes. Run each command in this directory.

Do not paste the output of `tailscale status`, `docker compose config` or
`docker inspect` into an issue or a pull request. That output can hold the tailnet
name, a device name, an email address or an auth key. The output of `checks.mjs` holds
none of these.

### 1. Run the local checks

Run `sh local-checks.sh`. Continue only when it prints
`RESULT: all local checks passed`.

### 2. Add the tags and the access rules to the tailnet policy

1. Open the Tailscale admin console. Go to **Access controls**.
2. Add the two tags to `tagOwners`.
3. Add the three grants to `grants`, and the rule to `ssh`.
4. Save the policy.

```json
{
  "tagOwners": {
    "tag:zelkova-trial": ["autogroup:admin"],
    "tag:zelkova-trial-router": ["autogroup:admin"]
  },
  "grants": [
    { "src": ["tag:zelkova-trial"], "dst": ["10.210.0.10/32"], "ip": ["tcp:445", "tcp:8080"] },
    { "src": ["tag:zelkova-trial"], "dst": ["10.210.0.20/32"], "ip": ["tcp:15432"] },
    { "src": ["autogroup:member"], "dst": ["tag:zelkova-trial-router"], "ip": ["tcp:22"] }
  ],
  "ssh": [
    { "action": "check", "src": ["autogroup:member"], "dst": ["tag:zelkova-trial-router"], "users": ["root"] }
  ]
}
```

Merge these entries into the policy that you have. Do not replace the whole policy.
The grants do not allow port 8081. Check `acl` expects a refusal there.

If the policy still has the default rule that allows all traffic, check `acl` fails.
Then the tag reaches each port. The manual run on 2026-12-11 showed this failure in
checks B and C. Remove that rule only in a test tailnet. Otherwise, write down the
failure and the reason.

### 3. Make two auth keys

1. Go to **Settings** > **Keys**.
2. Select **Generate auth key**. This key is for the router.
3. Set these options: not reusable, ephemeral, expiry 1 day.
4. Turn on **Tags**, and select `tag:zelkova-trial-router`.
5. If device approval is on in the tailnet, turn on **Pre-approved**.
6. Select **Generate key**. Copy the key, and keep the page open.
7. Make a second key for the operator. Use the same options, with two changes.
8. Make the second key reusable. The kernel run and the userspace run both use it.
9. Select `tag:zelkova-trial` for the second key.

Do not put a key in a file. Do not paste a key into an issue or a pull request.

### 4. Give the keys to the shell

`read -rs` reads each key with no echo and keeps it out of the shell history. Paste
each key, and then press Enter.

    read -rs TS_AUTHKEY_ROUTER && export TS_AUTHKEY_ROUTER
    read -rs TS_AUTHKEY_OPERATOR && export TS_AUTHKEY_OPERATOR

`compose.yaml` refuses to start while a variable is empty. `docker inspect` shows the
key in the environment of each Tailscale container. So remove the containers in step
10.

### 5. Start the office and the kernel-mode operator

    docker compose --profile tailnet --profile userspace build
    docker compose --profile tailnet up --detach router operator-ts

In the admin console, go to **Machines**. Check these points:

- `trial-office-router` has the tag `tag:zelkova-trial-router`.
- `trial-operator` has the tag `tag:zelkova-trial`.
- Both show **Expiry disabled**. Write down what the console shows.
- The router shows **Subnets** with an approval wait for `10.210.0.0/24`.

### 6. Check A: no route before the approval

Do not approve the route yet. Run the checks with the expectations of a container
with no Tailscale:

    docker compose --profile tailnet run --rm -e TRIAL_MODE=no-tailscale operator

Expected result: `RESULT: all checks passed`. Each check expects a refusal. So the
operator container has no path to the office before the approval.

### 7. Check B: kernel mode through the subnet router

1. In **Machines**, open the menu of `trial-office-router`.
2. Select **Edit route settings**.
3. Select `10.210.0.0/24`, and save.
4. Wait about 10 seconds. Then run the checks:

       docker compose --profile tailnet run --rm operator

Expected result: `RESULT: all checks passed`. These are the main lines:

- `INFO check route` shows `dev tailscale0`.
- `smb`, `webdav-get`, `webdav-list` and `pg` reach the office.
- `acl` expects a refusal on port 8081. It takes about 5 seconds.

Step 6 and local check 4 show that the operator container reaches nothing without
Tailscale. So this step does not take the operator off the tailnet.

Do not run `tailscale down` in `operator-ts`. The image `tailscale/tailscale` exits
when tailscaled leaves the running state. With v1.104.7, the container exits with
code 1, and its log shows this line:

    boot: tailscaled left running state (now in state "Stopped"), exiting

The `operator` container then has no network namespace to join, and no check can
run.

### 8. Check C: userspace mode

    docker compose --profile userspace up --detach operator-us-ts
    docker compose --profile userspace run --rm operator-us

The container `operator-us-ts` has no TUN device and no added capability.

Expected result: `RESULT: all checks passed`. These are the main lines:

- `INFO check route` shows no `tailscale0`.
- `webdav-get` and `webdav-list` reach the office through the HTTP proxy, with
  `NODE_USE_ENV_PROXY=1`.
- `webdav-no-env-proxy` expects a refusal. `fetch` ignores `HTTP_PROXY` without
  `NODE_USE_ENV_PROXY=1`.
- `pg` expects a refusal. `pg` has no proxy support.
- `pg-socks` and `smb-socks` reach the office through the SOCKS5 proxy.
- `acl` expects a refusal on port 8081.

### 9. Optional: the remote maintenance path of arrangement B

The router container stands in for an office server. It runs Tailscale SSH. On your
second device in the tailnet, run this command:

    tailscale ssh root@trial-office-router

Tailscale asks you to sign in again, because the `ssh` rule uses `check`. In the
session, run these commands:

    ip -4 addr
    wget -qO- http://10.210.0.10:8080/ 2>&1 | head -3

Expected result: the first command shows `10.210.0.2`, the address in the office network. The second
command shows `401 Unauthorized`, because the request has no password. So the
session reaches the office network. Write down each step that the console or the
command asked for.

### 10. Record the result and clean up

1. Copy the output of steps 6, 7 and 8 into a comment on #610.
2. Remove each container, network and image of the trial:

       docker compose --profile tailnet --profile userspace --profile local down --volumes --remove-orphans --rmi local

3. Remove the keys from the shell:

       unset TS_AUTHKEY_ROUTER TS_AUTHKEY_OPERATOR

4. In **Machines**, check that no trial device remains. Remove each one that
   remains. An ephemeral device goes away by itself some time after it stops.
5. In **Settings** > **Keys**, revoke both auth keys.
6. In **Access controls**, remove the entries of step 2.
7. Run `docker ps -a` and `docker network ls`. Check that no `zelkova-trial-0010`
   name remains.
