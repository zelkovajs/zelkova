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
4. Create a key ring:

       gcloud kms keyrings create zelkova-trial --location europe-west3

5. Create key A and key B:

       gcloud kms keys create master-a --keyring zelkova-trial --location europe-west3 --purpose encryption
       gcloud kms keys create master-b --keyring zelkova-trial --location europe-west3 --purpose encryption

### 2. Give credentials to the script

The script uses Application Default Credentials (ADC). Use your own account for the
first run:

    gcloud auth application-default login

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
credentials cannot use. Any name in a project that you cannot see is correct.

The script writes a state file to the temporary directory. Parts `8h` and `8i` read it.

### 4. Make a new key version

    gcloud kms keys versions create --key master-a --keyring zelkova-trial --location europe-west3 --primary
    node manual.mjs after-rotation

### 5. Disable the old key version

    gcloud kms keys versions disable 1 --key master-a --keyring zelkova-trial --location europe-west3
    node manual.mjs after-disable

### 6. Record the result

Copy the output of the three runs into a comment on issue #477. The output holds no
token and no key material. Then remove the keys:

    gcloud kms keys versions destroy 1 --key master-a --keyring zelkova-trial --location europe-west3

Do the same for version 2 of `master-a` and version 1 of `master-b`. KMS cannot
delete a key ring. A key ring with no key costs nothing.
