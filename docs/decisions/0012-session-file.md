# 0012. The encrypted session file

- Issue: #887
- Date: 2026-12-21
- Status: decided. The tests of #887 check each rule below. No trial ran.

## Question

`zelkova-browser login` sends the session to the instance with an upload code. An
identity proxy can refuse that request. The console login view fails on a site that
refuses an automated browser. #887 adds a third way: the command writes the session to
a file, and the person uploads the file in the console.

The file holds a signed-in session of a site account. So the file must not hold the
session as plain text. This record states how the command encrypts the file, how the
instance keeps the key, and how long the key lives.

## Decision

| Part | Choice |
| --- | --- |
| Key agreement | X25519, one key pair of the instance for each file, one new key pair of the command for each file |
| Key derivation | HKDF-SHA256 |
| Cipher | AES-256-GCM with a 12-byte random IV and a 16-byte tag |
| Associated data | `zelkova-session-file/1`, a zero byte, then the connection name |
| Key format | SPKI DER for a public key, PKCS #8 DER for a private key, each as base64url |
| Life of the key | 30 minutes, `SESSION_FILE_TTL_MS` |
| Dependency | None. Each primitive comes from `node:crypto`. |

### The steps

1. A person with the right clicks "Sign in with a session file" on the page of the
   connection. The console sends `POST /v1/browser-connections/<name>/session-file-keys`.
2. The instance makes an X25519 key pair. It adds an upload code row with the SHA-256
   of the public key as `code_hash`. It encrypts the private key with its `Crypto` and
   keeps it in `browser_upload_keys`, bound to that row.
3. The console shows a command line with the connection name, the instance URL, the
   `loginUrl`, the origins and the public key.
4. The command opens the login browser and waits for the sign-in. It keeps only the
   allowed origins. It then encrypts the session to the public key and writes the file.
5. The person uploads the file on the page of the connection. The console reads the
   file in memory and sends it with `PUT /v1/browser-connections/<name>/session-file`.
6. The instance finds the code row by the public key in the file, and marks the code
   used. It decrypts the file. Then it runs the session check and saves the session,
   as for each other upload.

### The encryption

The command makes a new X25519 key pair `e` for each file. With the public key `R` of
the instance, it computes these values:

    shared = X25519(e.private, R)
    salt   = raw(e.public) || raw(R)
    key    = HKDF-SHA256(shared, salt, "zelkova-session-file/1", 32 bytes)
    aad    = "zelkova-session-file/1" || 0x00 || connection name
    ciphertext, tag = AES-256-GCM(key, random 12-byte IV, aad, JSON of the state)

The salt binds the key to the two public keys. The associated data binds the file to
the connection. Each file has a new key, so a random IV never repeats under one key.
The command and the instance refuse a shared secret that has only zero bytes.

The file is JSON with these fields: `format`, `version`, `connection`, `publicKey`,
`ephemeralKey`, `iv`, `ciphertext` and `tag`. Each binary field is base64url.

### Why not HPKE

HPKE (RFC 9180) with DHKEM(X25519, HKDF-SHA256) and AES-256-GCM uses the same
primitives. `node:crypto` has no HPKE function, so HPKE needs a new dependency or a
hand-made key schedule. The construction above is the plain ECIES pattern. It uses one
HKDF call and needs no new code outside `node:crypto`.

## The rules of #887

- **Only the instance can read the file.** The private key never leaves the instance.
  The system store keeps it encrypted with the data keys.
- **One use.** The upload marks the code used before it decrypts the file. A second
  upload of the same file then fails. After the upload, the instance deletes the
  private key. A worker that is down, or no free context, gives 503. The code then
  stays valid, and the key stays, as for an upload code of the command.
- **A short life.** The key row has `purge_after` equal to the expiry. The retention job
  deletes it at its next run after the expiry. Each upload also refuses a code after
  its expiry. So a file is useless after the expiry, and the key goes within one
  `store.retention.interval` after it.
- **One connection.** The code row names the connection. The associated data holds
  the connection name. A file for a different connection fails at both checks.
- **A changed file.** AES-GCM refuses a changed ciphertext, IV, tag or connection. A
  changed public key or ephemeral key gives a different key, so the tag check fails.
- **Origins.** The command keeps only the allowed origins before the encryption. The
  instance filters the state again before it saves it.
- **The file on disk.** The command writes the file with the mode `0600` and the flag
  `wx`, so it refuses a path that exists. It writes no session to the output.
- **The upload.** The route takes only a console session. The caller must be the owner
  or hold `zelkova:adapters`. The body limit `server.maxBodyBytes` applies.
- **Logs.** No error and no log entry holds the content of the file. The admin entry
  `browser.session-saved` has `via: 'session-file'`.

## The life of the key

`UPLOAD_CODE_TTL_MS` is 10 minutes. The command of a session file sends no request,
so the person can sign in on one computer and upload on a different one. That move of
a file can take more than 10 minutes. The key of a session file lives 30 minutes. A
copy of the file that stays on a disk is useless after that time.

## Later: the session file replaces the upload code (#912)

The session file mode covers each case of the upload code mode. It also works when the
command cannot reach the instance, for example behind GCP IAP. The upload code mode
saved only the upload of the file. It also sent a full session with only the upload
code as its protection. The command encrypts a session file, and the file is useless after one upload
or after its expiry.

So #912 removed the upload code mode: the route `POST .../upload-codes`, the
`Zelkova-Upload-Code` header, the prompt for the code and `--identity-proxy`. The
command keeps `--url`, because its output names the console where the person uploads
the file. The table `browser_upload_codes` stays, because it holds the single-use row of
each session file key. `UPLOAD_CODE_TTL_MS` is gone.

## Later: one ticket and a normal browser process (#913)

A first real use on Linux needed six manual steps, and a copy of the long command line
lost a part of the key. So #913 changed the flow to three steps:

- The console gives one command:
  `npx -y @zelkovajs/adapter-browser@<version> login --ticket zks1_…`.
- The ticket is base64url JSON with a SHA-256 checksum of 4 bytes. The JSON holds the
  connection, the instance URL, the public key, the login URL, the origins and the expiry. The checksum
  finds a cut copy. It is not a signature. The ticket holds no secret. A ticket from a
  different person can name a different key and URL, as the old flags could. So a
  person copies the command only from their own console.
- The command checks the ticket before the sign-in, so an expired ticket fails early.
- The command starts the installed Chrome as a normal process with a temporary profile
  and `--remote-debugging-port=0`. Then it connects over CDP. Some sign-in pages refused
  the browser that `playwright-core` starts. The port is open on `127.0.0.1` only for the
  time of the login. At the end, the command stops Chrome and deletes the profile.
- The command writes a `.json` file to the `Downloads` folder by default. The dialog of
  the console takes a dropped file, and shows the result of the session check.

## Not checked

- A real site and a real identity proxy. The tests use a fake driver of the instance
  and a headless Chromium for the command.
- A file larger than `server.maxBodyBytes`. The base64url of the ciphertext adds a
  third to the size of the state.
