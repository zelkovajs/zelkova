# Trial 0005: passkeys and two-factor

This trial does the checks of issue #476. `docs/decisions/0005-passkeys-and-two-factor.md`
holds the results.

- `lib.mjs` is the trial server. It holds Better Auth with the plugins `passkey`,
  `twoFactor`, `jwt` and `mcp` on PGlite. It also serves a small console and the
  Content-Security-Policy of the console.
- `app.js` and `index.html` are the console pages: `/sign-in`, `/invite/<token>`,
  `/enroll`, `/account` and `/consent`.
- `migration.sql` is the migration for the two new plugins. `checks.mjs` compares it
  with the generator of Better Auth.
- `checks.mjs` does the automated checks 1 to 8. It uses a virtual authenticator in
  Chromium. It needs no network and no secret.
- `manual.mjs` does the manual run with a real authenticator. A person runs it.

The trial has its own `package.json` and its own lockfile, outside the pnpm workspace.
Run each command below in this directory, `trials/0005-passkeys-and-two-factor`.

    pnpm install --ignore-workspace --frozen-lockfile
    pnpm exec playwright install chromium

## The automated checks

    node checks.mjs

The script prints one `PASS`, `FAIL` or `INFO` line for each result. The last line is
`RESULT: all checks passed`, or the number of failed checks. The run takes about 30
seconds. It uses the ports 18451, 18452 and 18453 on `127.0.0.1`.

## The manual run

You need these things:

- Node.js 24 or later and pnpm.
- A browser with a real passkey provider. For example, use Chrome with the Google
  Password Manager, Safari with iCloud Keychain, Windows Hello, a phone or a security
  key.
- An authenticator app for TOTP, for example Google Authenticator or 1Password.

Use only the test accounts that the script creates. The trial keeps all data in
memory, and the data goes away when the script stops.

### 1. Start the trial server

    node manual.mjs 2>&1 | tee manual-run.log

The script listens on `http://127.0.0.1:8080` with `server.publicUrl`
`http://localhost:8080`. It prints two invitation URLs. `.gitignore` keeps
`manual-run.log` out of git. Keep the terminal open.

Open the URLs with `localhost`, not with `127.0.0.1`. The RP ID is `localhost`, and a
browser refuses it on `127.0.0.1`.

### 2. The owner: a passkey

1. Open the first URL, for the owner. Click **Use a passkey**.
2. Create the passkey with your passkey provider. The page then shows
   `Signed in as owner@example.com`.
3. Click **Sign out**. On the sign-in page, click **Sign in with a passkey**.
4. Select the passkey. The page shows `Signed in as owner@example.com` again.

### 3. The administrator: a password and TOTP

1. Open the second URL, for the administrator. Type a password of 12 characters or
   more. Click **Set the password**. The page opens `/enroll`, with no session.
2. Type the same password again. Click **Set up TOTP**.
3. Add the key to your authenticator app. The page shows the key and the backup codes.
   Copy one backup code to a note.
4. Type the code from the app. Click **Check the code**. The page shows
   `Signed in as admin@example.com`.
5. Click **Sign out**. Sign in with `admin@example.com` and the password. Type the
   code from the app. Click **Send the TOTP code**.
6. Click **Sign out**. Sign in with the password again. Type the backup code. Click
   **Send a backup code**.

When each part has a `PASS` line, the script prints the summary and stops. Otherwise,
press Ctrl+C to print the summary.

### 4. The origin of an HTTPS publicUrl (optional)

This step needs a tunnel or a reverse proxy that ends TLS and forwards to port 8080.
Set `PUBLIC_URL` to its HTTPS origin, and start the script again:

    PUBLIC_URL=https://<your-host> node manual.mjs 2>&1 | tee manual-run-https.log

Then do steps 2 and 3 with the new URLs. The RP ID is the host of `PUBLIC_URL`.

### 5. Report the result

Copy the `PASS`, `FAIL` and `INFO` lines and the summary from the log into issue #476.
The lines hold no password, code, token or cookie. Name the browser and the passkey
provider. Then delete the test entries from your passkey provider and from the
authenticator app.

| Part | Check |
| --- | --- |
| `M1` | The owner accepts the invitation with a passkey of a real authenticator. The line shows `device_type`, `backed_up`, `transports` and `aaguid`. |
| `M2` | The owner signs in again with the passkey. |
| `M3` | The administrator sets a password and gets no session. |
| `M4` | The administrator enrolls TOTP with a real authenticator app. |
| `M5` | The administrator signs in with the password and a TOTP code. |
| `M6` | The administrator signs in with the password and a backup code. |
