# Trial 0006: Google Cloud KMS as a key provider adapter

This trial does the checks of issue #477. `docs/decisions/0006-gcp-kms.md` holds the
results.

- `key-gcp-kms.mjs` is a sketch of the package `@zelkovajs/key-gcp-kms`.
- `load-provider.mjs` is a sketch of the code in the core that finds the provider.
- `fake-kms.mjs` is a fake Cloud KMS and a fake metadata server on `127.0.0.1`.
- `checks.mjs` does the automated checks 1 to 7. It needs no network and no secret.
- `manual.mjs` does the manual check 8 against a real Cloud KMS key. A person runs it.

The trial has its own `package.json` and its own lockfile, outside the pnpm workspace.
Run each command below in this directory, `trials/0006-gcp-kms`.

    pnpm install --ignore-workspace --frozen-lockfile

## The automated checks

    node checks.mjs

The script prints one `PASS`, `FAIL` or `INFO` line for each result. The last line is
`RESULT: all checks passed`, or the number of failed checks.

## The manual run with Cloud KMS

You need these things:

- Node.js 24 or later and pnpm.
- A Google Cloud project with a billing account. Two software keys cost about
  USD 0.12 for each month. KMS charges USD 0.03 for each 10,000 calls.
- The Google Cloud CLI, `gcloud`.

### 1. Create two keys

1. Sign in to the CLI: `gcloud auth login`.
2. Set your project: `gcloud config set project <project>`.
3. Turn on the KMS API: `gcloud services enable cloudkms.googleapis.com`.
4. Create a key ring. The steps use `europe-west3`, but any KMS location is correct.
   If you use a different location, change it in each command below.

       gcloud kms keyrings create zelkova-trial --location europe-west3

5. Create key A and key B:

       gcloud kms keys create master-a --keyring zelkova-trial --location europe-west3 --purpose encryption
       gcloud kms keys create master-b --keyring zelkova-trial --location europe-west3 --purpose encryption

### 2. Give credentials to the script

The script uses Application Default Credentials (ADC). Use your own account for the
first run:

    gcloud auth application-default login

On a remote machine with no browser, add `--no-launch-browser`. The command then
prints a URL, and you paste the code from that URL back.

The ADC file can name a quota project. Google bills the KMS calls to that project, and
that project must have the KMS API turned on. If the quota project is a different
project, set the key's project for the run:

    export GOOGLE_CLOUD_QUOTA_PROJECT=<project>

Your account needs the role `roles/cloudkms.cryptoKeyEncrypterDecrypter` on both keys.
The owner of the project has it already. For a second run as a service account, give
the role to the service account on each key:

    gcloud kms keys add-iam-policy-binding master-a --keyring zelkova-trial --location europe-west3 \
      --member serviceAccount:<email> --role roles/cloudkms.cryptoKeyEncrypterDecrypter

Then set `GOOGLE_APPLICATION_CREDENTIALS` to the key file of the service account. Do
not put a key file in the repository.

### 3. Run the main checks

Set the two key names. Replace `<project>` with your project ID.

    export ZELKOVA_MASTER_KEY_REF=projects/<project>/locations/europe-west3/keyRings/zelkova-trial/cryptoKeys/master-a
    export ZELKOVA_NEW_MASTER_KEY_REF=projects/<project>/locations/europe-west3/keyRings/zelkova-trial/cryptoKeys/master-b
    node manual.mjs

For part `8g`, you can also set `ZELKOVA_TRIAL_DENIED_REF` to a key that your
credentials cannot use. Use a project that exists, but that your credentials cannot
use. For a project that does not exist, KMS gives `404 NOT_FOUND`, not `403`, and
part `8g` fails. The key ring and the key in the name do not have to exist:

    export ZELKOVA_TRIAL_DENIED_REF=projects/bigquery-public-data/locations/europe-west3/keyRings/x/cryptoKeys/y

The script writes a state file to the temporary directory. Parts `8h` and `8i` read it.

KMS applies a change of the primary version or of a version state some time after the
`gcloud` command ends. In the run of 2026-12-09, a disabled version still decrypted
at once, and failed 2 minutes later. So after each `gcloud` command in steps 4 and 5,
wait 3 minutes. Then run the script.

### 4. Make a new key version

    gcloud kms keys versions create --key master-a --keyring zelkova-trial --location europe-west3 --primary

Wait 3 minutes. Then run part `8h`:

    node manual.mjs after-rotation

### 5. Disable the old key version

    gcloud kms keys versions disable 1 --key master-a --keyring zelkova-trial --location europe-west3

Wait 3 minutes. Then run part `8i`:

    node manual.mjs after-disable

If a part fails, wait 3 more minutes, and run that part again.

### 6. Record the result

Copy the output of the three runs into a comment on issue #477. The output holds no
token and no key material. Then remove the keys:

    gcloud kms keys versions destroy 1 --key master-a --keyring zelkova-trial --location europe-west3

Do the same for version 2 of `master-a` and version 1 of `master-b`. KMS destroys a
version after its scheduled time, 30 days by default. KMS does not bill a version
that waits for its destruction. KMS cannot delete a key or a key ring. A key with no
enabled and no disabled version costs nothing. A key ring costs nothing.

If you gave the role to a service account, remove its binding with
`gcloud kms keys remove-iam-policy-binding`. Use the same arguments as the binding
in step 2.
