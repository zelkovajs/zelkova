# Reach the office through Tailscale

An operator can run Zelkova for an organization in two arrangements.

- In [arrangement A](./arrangement-a.md), Zelkova runs in the cloud of the operator.
  Some data of the organization stays in its office, for example on a NAS. Tailscale
  carries the traffic from each instance to the office.
- In [arrangement B](./arrangement-b.md), Zelkova runs on a server in the office. It
  needs no tailnet path to its data. Tailscale carries only the maintenance path of
  the operator.

Each machine joins a tailnet with an outbound connection. So the office opens no port
toward the internet. The organization owns the tailnet, and it invites the staff of
the operator as administrators.

::: warning Checked on a test tailnet, not in a real office
On 2026-12-11, Zelkova checked this setup on a test tailnet with a stand-in office.
These parts passed:

- the tags, the grants and the approval of the route in the admin console;
- a sidecar in kernel mode, with SMB, WebDAV and PostgreSQL through the subnet router;
- a sidecar in userspace mode, with `fetch` through the HTTP proxy.

The check did not cover these parts:

- a real NAS and a real office device: a container was the subnet router;
- the state volume of the sidecar: the check used ephemeral devices;
- `autoApprovers`: an administrator approved the route in the admin console. A later
  run saw no automatic approval, as step 2 states;
- a call to a model or to the key service through the proxy of tailscaled, and
  `NO_PROXY`;
- a `5xx` answer from tailscaled in userspace mode;
- the maintenance path of arrangement B. Its part has the mark
  <Badge type="warning" text="not yet checked" />.

[Issue #610](https://github.com/zelkovajs/zelkova/issues/610) holds the result.
:::

## The parts of arrangement A

| Part | Where it runs | What it does |
| --- | --- | --- |
| The office device | an always-on Linux device in the office | It is the subnet router of the office network |
| The sidecar | a container beside each instance | It joins the tailnet for the instance |
| The tailnet policy | the admin console of Tailscale | It lets each instance reach only the office hosts and ports that its adapters use |

## 1. Write the tailnet policy

Open the admin console of Tailscale, and go to **Access controls**. Merge these
entries into the policy of the tailnet. Do not replace the whole policy.

<<< ../../../examples/deployment/arrangement-a/tailnet-policy.json

The addresses `192.0.2.x` are placeholders. Replace them with the addresses of the
office network.

- `tag:zelkova` marks each instance, and `tag:office-router` marks the office device.
  `autogroup:admin` owns both tags. So the invited staff can make auth keys for them.
- Each grant lets `tag:zelkova` reach one office host on the ports that an adapter
  uses. In the sample, the NAS at `192.0.2.10` gives SMB on port 445. A database host
  at `192.0.2.20` gives PostgreSQL on port 5432.
- No grant has `tag:zelkova` as its destination. Zelkova needs no inbound connection
  from the tailnet.
- `autoApprovers` can approve the route of the office device. In a test run, it did
  not approve the route. So check the route after step 2.

::: warning Remove the rule that allows all traffic
The default policy of a new tailnet has a rule that allows all traffic. With that
rule, `tag:zelkova` reaches each port of each office host, and the grants limit
nothing. The check on a test tailnet showed this. Replace the rule with rules for the
people of the organization.
:::

A tagged auth key makes a device that belongs to the tag, not to a person. So a person
who leaves the organization does not take the device away. A tagged device has no key
expiry by default.

## 2. Set up the office device

The office needs one always-on device that runs Tailscale in kernel mode. The operator
supplies a small Linux device for it, ready configured. This device does not depend on
the NAS vendor, and it can run Tailscale SSH. The Tailscale package of a NAS cannot
run Tailscale SSH.

1. Install Tailscale on the device. [Install Tailscale on Linux](https://tailscale.com/kb/1031/install-linux)
   states the steps.
2. Let the device forward IP packets:

   ```sh
   echo 'net.ipv4.ip_forward = 1' | sudo tee /etc/sysctl.d/99-tailscale.conf
   sudo sysctl -p /etc/sysctl.d/99-tailscale.conf
   ```

3. Start Tailscale as the subnet router of the office network:

   ```sh
   sudo tailscale up --advertise-routes=<office subnet> --advertise-tags=tag:office-router --ssh
   ```

4. Open the URL that the command prints, and sign in as an administrator of the tailnet.
5. Check the route of the device in **Machines**. If the route waits for an approval,
   approve it by hand. Open the menu of the device, and select **Edit route settings**.

::: warning `autoApprovers` did not approve the route
The manual run of milestone 6 on 2026-12-11 had an `autoApprovers` entry for the
route. The entry named the router tag. The router joined with an auth key that had the
tag, and it advertised the route. The route stayed unapproved, and an administrator
approved it by hand. No run found the cause.
[Issue #618](https://github.com/zelkovajs/zelkova/issues/618) holds the result.
:::

## 3. Run a sidecar beside each instance

tailscaled runs in its own container from the image `tailscale/tailscale`, beside each
instance. The instance container shares the network namespace of the sidecar. The
Zelkova image does not hold Tailscale. [Arrangement A](./arrangement-a.md#_4-run-the-instances)
shows the Compose file of one instance and its sidecar.

- **Kernel mode.** The sidecar needs `/dev/net/tun` and the capability `NET_ADMIN`.
  Only the sidecar gets them. Each program in the namespace then reaches the office
  with no proxy.
- **`--accept-routes`.** Linux turns off the subnet routes by default. So the sidecar
  sets this option.
- **The device name.** The sidecar uses the `ZELKOVA_INSTANCE_ID` of the instance as
  its device name.
- **The state.** The sidecar keeps its state in a volume of its own instance, with
  `TS_STATE_DIR`. A restart then keeps the device, its name and its approval.

Give the sidecar an auth key only at its first start. Make one key for each instance:

1. In the admin console, go to **Settings** > **Keys**.
2. Select **Generate auth key**.
3. Turn off **Reusable** and **Ephemeral**.
4. Turn on **Tags**, and select `tag:zelkova`.
5. If device approval is on in the tailnet, turn on **Pre-approved**.
6. Select **Generate key**.

`docker inspect` shows the key in the environment of the sidecar. So after the first
start, make the sidecar again without the key. [Arrangement A](./arrangement-a.md#_4-run-the-instances)
shows the commands.

The sidecar exits when tailscaled leaves the running state, for example after
`tailscale down` in the sidecar. The instance then loses its network. The Compose
file of arrangement A sets `restart: unless-stopped` on the sidecar, so Docker starts
the sidecar again. The state volume keeps the login of the sidecar, so the sidecar
needs no key. The instance does not restart, and it can stay in the old network
namespace of the sidecar. If the instance has no network after the restart, restart
the instance too:

```sh
docker compose restart app
```

The check on a test tailnet did not check the instance after such a restart.

The instance can start before the sidecar has its routes. An adapter that fails to
open is then unavailable. In kernel mode, a later call of `adapter-postgres` connects
again.

A host with no grant gives no answer. The instance then waits at most 5 seconds for
the adapter at startup, and starts without it. The adapter is unavailable until its
connection timeout ends. This limit applies to a model adapter too, for example for an
Ollama host on the tailnet.

## 4. Userspace mode

Use userspace mode only on a platform with no TUN device, such as Cloud Run. In this
mode, a program reaches the tailnet only through the HTTP proxy or the SOCKS5 proxy of
tailscaled. Zelkova supports only HTTP traffic to the office in this mode.

Give the sidecar the address of its HTTP proxy, for example
`TS_OUTBOUND_HTTP_PROXY_LISTEN=localhost:1056`. Then set these variables on the
instance:

```sh
export NODE_USE_ENV_PROXY=1
export HTTP_PROXY=http://localhost:1056
export HTTPS_PROXY=http://localhost:1056
```

- `adapter-http` and each other `fetch` then go through tailscaled. Without
  `NODE_USE_ENV_PROXY=1`, `fetch` ignores the proxy variables.
- tailscaled sends each address that is not on the tailnet to the normal network. So
  the calls to a model and to the key service still work. `NO_PROXY` keeps a host off
  the proxy.
- `adapter-postgres` has no proxy setting. It cannot reach an office database in this
  mode.
- A kernel mount of an SMB or NFS share is not possible in this mode.
- A port with no grant gives no answer, so `fetch` stops at its timeout. tailscaled
  can also answer a refused or closed path with a `5xx` status. The HTTP API adapter
  maps it to `source_unavailable`, as it maps each `5xx`.

A platform with no volume for each instance, such as Cloud Run, cannot keep the state
of the sidecar. Use an ephemeral device there. An OAuth client of Tailscale then makes
the auth key of each new device.

## 5. Read the office NAS

Zelkova reads a NAS in one of two ways.

- **A mount and `FileSystemAdapter`.** The host of the instance is a VM that runs
  Tailscale in kernel mode. The VM mounts the share over SMB or NFS. The container
  gets the mount as a volume, and the `mount` setting of the adapter names it. Each
  host needs its own mount.
- **A database on the NAS and `adapter-postgres`.** This way works in kernel mode
  with no change.

The sidecar does not carry the traffic of the VM itself. So for a mount, the VM also
joins the tailnet with the tag `tag:zelkova`, before the mount:

```sh
sudo tailscale up --advertise-tags=tag:zelkova --accept-routes
```

Do not mount the share inside the container. A mount there needs `CAP_SYS_ADMIN`.
`adapter-http` cannot read a WebDAV share, because it reads only JSON.
[The file system adapter](../concepts/file-contexts.md#the-file-system-adapter)
states the `mount` setting.

## 6. The browser worker

The [browser worker](./deploy.md#_8-run-a-browser-worker) is a separate container. So
the sidecar of the instance does not carry its traffic. For a website in the office,
let the worker share the namespace of a sidecar in kernel mode. Zelkova does not
support a website in the office in userspace mode.

## 7. The maintenance path of arrangement B <Badge type="warning" text="not yet checked" />

In arrangement B, the office server joins the tailnet of the organization in kernel
mode. The staff of the operator then log in to it with Tailscale SSH. The server opens
no port toward the internet.

Merge these entries into the policy of the tailnet:

<<< ../../../examples/deployment/arrangement-b/tailnet-policy.json

- `tag:zelkova-server` marks the office server.
- The grant lets the administrators reach port 22 and the HTTPS port of the reverse
  proxy in front of Zelkova.
- The `ssh` rule has the action `check`. So a person signs in again before each
  session.

Install Tailscale on the server. Then start it with the tag and Tailscale SSH:

```sh
sudo tailscale up --advertise-tags=tag:zelkova-server --ssh
```

Open the URL that the command prints, and sign in as an administrator of the tailnet.
A person of the staff then logs in from a device in the tailnet:

```sh
tailscale ssh root@<device name of the server>
```

## Next steps

- [Arrangement A](./arrangement-a.md) states each step of a deployment in the cloud
  of the operator.
- [Arrangement B](./arrangement-b.md) states each step of a deployment on an office
  server.
