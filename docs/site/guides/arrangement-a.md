# Arrangement A: run Zelkova in the cloud of the operator

In arrangement A, an operator runs Zelkova in its own cloud for one organization. The
deployment has two or more instances, a PostgreSQL server and a key in Cloud KMS. The
instances reach the office of the organization through its tailnet.

This guide states the steps of the operator. [Deploy an instance](./deploy.md) states
each part of one instance in more detail.

## What the organization gives

- An owner: one person who accepts the first invitation and invites the colleagues.
- A tailnet of Tailscale, with the staff of the operator as administrators.
- The decisions that only the organization can make: who runs and approves what,
  which models can see its data, and the budgets.

The organization also decides who holds the key in Cloud KMS. The key can be in the
project of the operator or in a cloud account of the organization.

## 1. Connect the office

1. The organization makes its tailnet. It invites the staff of the operator as
   administrators.
2. Write the tailnet policy. [Reach the office through Tailscale](./tailscale.md#_1-write-the-tailnet-policy)
   states it.
3. Install the office device as the subnet router. An administrator approves its
   route. [Set up the office device](./tailscale.md#_2-set-up-the-office-device)
   states the steps.

## 2. Prepare PostgreSQL and the key

1. Run a PostgreSQL server of version 16 or later. Make a database and a user for
   Zelkova.
2. Make the key in Cloud KMS. [Set up Google Cloud KMS](./deploy.md#set-up-google-cloud-kms)
   states the commands.
3. Give the service account of the instances the role
   `roles/cloudkms.cryptoKeyEncrypterDecrypter` on that key.

Give each instance a direct connection to PostgreSQL. A transaction-mode pooler does
not work. On a Compute Engine VM, the service account of the VM gives the access
token for Cloud KMS. So the VM needs no key file.

## 3. Build the image and apply the migrations

Add the packages of the key service and the secret store to the project:

```sh
npm install @zelkovajs/key-gcp-kms @zelkovajs/secrets-1password
```

Build the image of the application, and push it to the registry of the operator.
[Build the container image](./deploy.md#build-the-container-image) states the image.

```sh
docker build -t <registry>/<image>:<tag> .
docker push <registry>/<image>:<tag>
```

Write the file `zelkova.env` with the variables of [step 2 of the deploy guide](./deploy.md#_2-set-the-environment).
Write one `NAME=value` line for each variable, without `export`. Set
`NODE_ENV=production` in it too. Set `ZELKOVA__SERVER__PUBLIC_URL` to the URL of the
domain of the deployment. Do not set `ZELKOVA_INSTANCE_ID` there, because each
instance has its own ID.

Then apply the migrations once, with a one-off container of the image:

```sh
docker run --rm --env-file zelkova.env <registry>/<image>:<tag> migrate
```

## 4. Run the instances

Run two or more instances, each one on its own VM. Each instance has a Tailscale
sidecar in kernel mode. This Compose file runs one instance and its sidecar:

<<< ../../../examples/deployment/arrangement-a/compose.yaml

Do these steps on each VM:

1. Put `compose.yaml` and `zelkova.env` in one directory.
2. Write the file `.env` in the same directory. It sets `ZELKOVA_IMAGE` and
   `ZELKOVA_INSTANCE_ID` for Compose. Give each VM its own `ZELKOVA_INSTANCE_ID`.
3. Make a tagged auth key for the sidecar. [Run a sidecar beside each instance](./tailscale.md#_3-run-a-sidecar-beside-each-instance)
   states the steps.
4. Start the instance with the key. `read -rs` keeps the key out of the shell history:

   ```sh
   read -rs TS_AUTHKEY && export TS_AUTHKEY
   docker compose up -d
   ```

5. Make the sidecar again without the key. The state volume keeps the device:

   ```sh
   unset TS_AUTHKEY && docker compose up -d
   ```

Put a load balancer in front of the instances. The load balancer ends TLS for the
domain of the deployment, and it sends the requests to port 8080 of each VM. Let it
check `GET /readyz` of each instance. Let the firewall of the cloud allow port 8080
only from the load balancer.

## 5. Create the owner

Run `accounts create-owner` as a one-off container:

```sh
docker run --rm --env-file zelkova.env <registry>/<image>:<tag> accounts create-owner --email <email of the owner> --name "<name of the owner>"
```

The command prints an invitation URL. The URL is valid for 24 hours. Send it to the
owner of the organization.

## 6. Set up the backups

Set up the backups of the database. Then restore one backup into a separate database
as a drill. [Backup and restore](./backup-and-restore.md) states the steps and the
drill.

## Upgrade to a new version

An upgrade has two steps:

1. Run `migrate` of the new image as a one-off container, while the old instances
   run.
2. Replace the instances one at a time. Before the next replacement, wait until
   `/readyz` of the new instance answers `200`.

On each VM, set `ZELKOVA_IMAGE` in `.env` to the new image. Then replace the
instance, and check it:

```sh
docker compose up -d app
curl -fsS http://127.0.0.1:8080/readyz
```

A rollback replaces the instances with the old image. Then run `migrate` of the old
image. [Upgrade to a new version](./deploy.md#upgrade-to-a-new-version) states what
happens to the runs in each case.

## Next steps

- [Reach the office through Tailscale](./tailscale.md) states the network path to the
  office.
- [Backup and restore](./backup-and-restore.md) states the backup of the database and
  the master key.
