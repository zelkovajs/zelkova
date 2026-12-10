# Arrangement B: run Zelkova on an office server

In arrangement B, Zelkova runs on a server in the office of the organization. It
reaches the data of the organization on the office network. The operator maintains
the server from a distance, through the tailnet of the organization.

This guide states the steps of the operator. [Deploy an instance](./deploy.md) states
each part of one instance in more detail.

## What the organization gives

- A Linux server in its office that runs Docker with Compose.
- Outbound internet access from the server to the image registry, the model providers
  and the key service.
- A tailnet of Tailscale, with the staff of the operator as administrators.
- An owner and the decisions, as in [arrangement A](./arrangement-a.md#what-the-organization-gives).

The instance needs the key service each time it starts. A running instance continues
through an internet outage, but a restart during the outage fails.

## 1. Join the tailnet

Let the server join the tailnet of the organization with the tag `tag:zelkova-server`.
[The maintenance path of arrangement B](./tailscale.md#_7-the-maintenance-path-of-arrangement-b)
states the policy and the commands.

## 2. Prepare the project

Add the packages of the key service and the secret store to the project:

```sh
npm install @zelkovajs/key-gcp-kms @zelkovajs/secrets-1password
```

Build the image, and push it to the registry of the operator.
[Build the container image](./deploy.md#build-the-container-image) states the image.

Make the key in Cloud KMS. [Set up Google Cloud KMS](./deploy.md#set-up-google-cloud-kms)
states the commands. The office server is not in Google Cloud, so the instance needs
the key file of a service account. Make the key file, and give the service account the
role `roles/cloudkms.cryptoKeyEncrypterDecrypter` on the key:

```sh
gcloud iam service-accounts keys create gcp-service-account.json --iam-account <service account>
```

## 3. Copy the Compose files to the server

1. Copy the `compose.yaml` of the project to a directory on the server. The file runs
   one instance from the image, and PostgreSQL in a container with a volume.
2. Put the file `compose.override.yaml` below in the same directory. The instance
   then reads the master key from Cloud KMS.
3. Write the file `.env` in the same directory. Give it the mode `0600`.

<<< ../../../examples/deployment/arrangement-b/compose.override.yaml

Docker Compose reads `compose.override.yaml` together with `compose.yaml`. It reads
each `${...}` value from `.env`:

| Variable | Value |
| --- | --- |
| `ZELKOVA_IMAGE` | the image in the registry, for example `<registry>/<image>:<tag>` |
| `POSTGRES_PASSWORD` | a new random password for PostgreSQL |
| `ZELKOVA_PUBLIC_URL` | the URL of the domain of the deployment |
| `ZELKOVA_MASTER_KEY_REF` | the resource name of the key in Cloud KMS |
| `OP_SERVICE_ACCOUNT_TOKEN` | the token of the 1Password service account |
| `GCP_KEY_FILE` | the absolute path of the key file on the server |

The process in the container runs as the user `nonroot` (UID 65532). So let that user
read the key file, and nobody else:

```sh
sudo chown 65532 <key file>
sudo chmod 0400 <key file>
```

`compose.yaml` sets the fixed `ZELKOVA_INSTANCE_ID` `app`. So a new container recovers
the runs of the old one at its start. It also gives the instance 60 seconds after
`SIGTERM` before Docker sends `SIGKILL`. That time is more than `app.shutdownTimeout`.

## 4. Add a reverse proxy

Run a reverse proxy on the server. The proxy ends TLS for the domain of the
deployment, and it sends each request to `127.0.0.1:8080`.

- Only the proxy publishes a port. The instance publishes port 8080 only on
  `127.0.0.1`, and PostgreSQL publishes no port.
- Let the proxy listen on the office network and on the tailnet address of the server.
- Do not forward a port of the office router to the server. The server opens no port
  toward the internet.

## 5. Start the instance

Run these commands in the directory of `compose.yaml`:

```sh
docker compose pull app
docker compose run --rm app migrate
docker compose up -d
```

Then create the owner. The command prints an invitation URL. Send it to the owner.

```sh
docker compose run --rm app accounts create-owner --email <email of the owner> --name "<name of the owner>"
```

## 6. Back up the database

Write a script that backs up the database to storage outside the office. A backup
outside the office survives a fire or a theft in the office. The script runs this
command in the directory of `compose.yaml`:

```sh
docker compose exec -T db pg_dump -U postgres --format=custom zelkova > <backup file>
```

Then the script copies the file to the storage outside the office. Run the script each
night from cron or a systemd timer. [Backup and restore](./backup-and-restore.md)
states how to keep the backup and the master key apart.

## Upgrade to a new version

1. Set `ZELKOVA_IMAGE` in `.env` to the new image.
2. Pull the new image, and apply its migrations:

   ```sh
   docker compose pull app
   docker compose run --rm app migrate
   ```

3. Replace the instance with `docker compose up -d`.

One instance means a short stop. The new container recovers each waiting run at its
start. [Upgrade to a new version](./deploy.md#upgrade-to-a-new-version) states what
happens to the runs.

## Next steps

- [Reach the office through Tailscale](./tailscale.md) states the maintenance path.
- [Backup and restore](./backup-and-restore.md) states the restore steps.
