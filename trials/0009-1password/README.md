# Trial 0009: 1Password as a secret store

This trial does the checks of issue #497. `docs/decisions/0009-1password.md` holds the
results.

- `secret-1password.mjs` is a sketch of a secret store adapter package for 1Password.
  The package `@zelkovajs/secrets-op` in `packages/secrets-op` came from it.
- `secret-watch.mjs` is a sketch of the code in the core that reads the secrets and
  sees a change.
- `fake-1password.mjs` is a fake SDK client. It needs no network and no account.
- `checks.mjs` does the automated checks 1 to 8. It needs no network and no token.
- `manual.mjs` does the manual check 8 against a real 1Password vault. A person runs it.
  It tests the sketch or the package. The part "Test the package" below states how.

The trial has its own `package.json` and its own lockfile, outside the pnpm workspace.
Run each command below in this directory, `trials/0009-1password`.

    pnpm install --ignore-workspace --frozen-lockfile

## The automated checks

    node checks.mjs

The script prints one `PASS`, `FAIL` or `INFO` line for each result. The last line is
`RESULT: all checks passed`, or the number of failed checks.

Check 8 runs `manual.mjs` against the fake, with `ZELKOVA_TRIAL_FAKE=1`. The fake
sends no HTTP request, so parts `8g` to `8j` print an `INFO` line and do nothing.

Check 8 runs `manual.mjs` in the sketch mode and in the package mode. The package mode
needs the built package. If the package has no build, check 8 prints an `INFO` line
and does only the sketch mode.

## The manual run with 1Password

You need these things:

- Node.js 24 or later and pnpm.
- A 1Password account. Use an account that you can test with, not the account of your
  organization.
- Permission to create a vault and a service account in that account.

The run calls 1Password about 20 times. A call can send more than one request, and the
count is one of the results. The smallest daily limit is 1,000 requests for each
account. So by estimate, the run uses less than a tenth of that limit.

### 1. Make a test vault and a test item

1. Sign in to 1Password.com or to the 1Password app.
2. Create a vault with the name `Zelkova Trial`.
3. In that vault, create a Password item with the title `trial-secret`.
4. Give the password field a random value of 20 characters or more. Do not use a
   real secret.

The script checks that no output line holds the value. A short value can match other
text by chance.

### 2. Make a service account

1. Sign in to 1Password.com.
2. Go to **Developer** > **Directory**. Under Infrastructure Secrets Management,
   select **Other**, then **Create a Service Account**.
3. Give the service account the name `zelkova-trial`. Do not let it create vaults.
4. Give it access to the vault `Zelkova Trial` only.
5. In the settings of that vault, give it the read permission only. You cannot change
   the permissions later.
6. Select **Create Account**. Then select **Save in 1Password**. 1Password shows the
   token once.

A service account cannot get access to a Personal, Private or Employee vault. It also
cannot get access to the default Shared vault.

Do not put the token in a file in the repository. Do not paste it into an issue or a
pull request.

### 3. Run the main checks

Set the token in the shell of the run. A space before the command keeps it out of the
history of most shells.

     export OP_SERVICE_ACCOUNT_TOKEN='<token>'
    export ZELKOVA_TRIAL_REF='op://Zelkova Trial/trial-secret/password'
    node manual.mjs

The script writes a state file to the temporary directory. Part `8k` reads it.

Part `8i` waits up to 65 seconds. It shows whether the SDK stops a request that gets no
answer.

For part `8f`, you can also check the token of a deleted service account:

1. Create a second service account, for example `zelkova-trial-deleted`.
2. Copy its token, and then delete the service account.
3. Set `ZELKOVA_TRIAL_REVOKED_TOKEN` to that token, and run `node manual.mjs` again.

### 4. Change the value

1. In 1Password, change the value of the password field of `trial-secret`.
2. Run part `8k`:

       node manual.mjs after-change

If part `8k` fails, wait 1 minute, and run it again. Write down the time between the
change and the first pass.

### 5. Optional: compare the request counts

The script counts the HTTP requests of the SDK. 1Password CLI shows the count that
1Password itself keeps:

    op service-account ratelimit

Run the command before and after `node manual.mjs`. The command uses the token in
`OP_SERVICE_ACCOUNT_TOKEN`.

### 6. Record the result

Copy the output of the runs into a comment on #497. The output holds no token and no
secret value. It holds the length of the value and the first 16 hex digits of its
SHA-256.

Then clean up:

1. Delete the service account `zelkova-trial`.
2. Delete the vault `Zelkova Trial`.
3. Unset the variable: `unset OP_SERVICE_ACCOUNT_TOKEN`.

## Test the package

By default, `manual.mjs` tests the sketch `secret-1password.mjs`. To test the package
`@zelkovajs/secrets-op`, set `TRIAL_ADAPTER=package`. The script then loads
`packages/secrets-op/dist/index.js`. The package uses its own `createClient` and its
own copy of the SDK.

Do steps 1 and 2 of "The manual run with 1Password" first. You can use the vault,
the item and the service account of a sketch run. After the package run, do the
cleanup of step 6 of that part.

### 1. Build the package

Run these commands in the repository root, not in the trial directory:

    pnpm install --frozen-lockfile
    pnpm --filter '@zelkovajs/secrets-op...' build

### 2. Run the main checks with the package

Run these commands in the trial directory, `trials/0009-1password`. Set `LOG_DIR` to a
directory outside the repository. Each run writes its output to a log file there.

    pnpm install --ignore-workspace --frozen-lockfile
    export LOG_DIR=/tmp
    export TRIAL_ADAPTER=package
    export ZELKOVA_TRIAL_REF='op://Zelkova Trial/trial-secret/password'
    read -rs OP_SERVICE_ACCOUNT_TOKEN
    export OP_SERVICE_ACCOUNT_TOKEN
    node manual.mjs 2>&1 | tee "$LOG_DIR/trial-0009-package-main.log"

The command `read -rs` shows no prompt and no text. Paste the token, and then push
Enter. The token stays in the memory of the shell only. Do not put it in a file, an
issue or a chat.

The first line of the run names the file of the package and its version. Part `8c`
also does one direct call of the SDK, outside the package. The package gives no vault
ID and no item ID, so this call gets them for the ID form of the reference.

### 3. Optional: the token of a deleted service account

To check part `8f` with a deleted service account, make that token as step 3 of "The manual run
with 1Password" states. Then run these commands:

    read -rs ZELKOVA_TRIAL_REVOKED_TOKEN
    export ZELKOVA_TRIAL_REVOKED_TOKEN
    node manual.mjs 2>&1 | tee "$LOG_DIR/trial-0009-package-revoked.log"
    unset ZELKOVA_TRIAL_REVOKED_TOKEN

### 4. Change the value, and run part 8k

1. In 1Password, change the value of the password field of `trial-secret`.
2. Run part `8k`:

       node manual.mjs after-change 2>&1 | tee "$LOG_DIR/trial-0009-package-after-change.log"

If part `8k` fails, wait 1 minute, and run it again. Write down the time between the
change and the first pass.

The package mode keeps its own state file. So a sketch run and a package run do not
change the state of each other.

### 5. Record the result

Copy the log files into a comment on #589. Then do the cleanup of step 6 of "The
manual run with 1Password". Then run this command:

    unset OP_SERVICE_ACCOUNT_TOKEN TRIAL_ADAPTER
