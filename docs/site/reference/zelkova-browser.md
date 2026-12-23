# The zelkova-browser command

The package `@zelkovajs/adapter-browser` gives the command `zelkova-browser`. It has
one subcommand, `login`.

```sh
zelkova-browser login --ticket <ticket> [--session-file <path>.json]
  [--executable-path <path>] [--browser-arg <argument>]...
  [--no-device-bound-sessions] [--cdp-url <address>]
```

The command writes an encrypted session file and sends no request to the instance.
The console gives the full command, with the version of the instance:

```sh
npx -y @zelkovajs/adapter-browser@<version> login --ticket zks1_…
```

[Log in on your computer](../guides/browser-adapter.md#log-in-on-your-computer) states
the steps.

| Argument | What it does |
| --- | --- |
| `--ticket` | The ticket from the console. It holds the connection, the public URL of the instance, the one-time public key, the login URL, the origins and the expiry. It holds no secret |
| `--session-file` | Optional. The path of the new file. The path must end in `.json`. The command refuses a path that exists. The default is `<connection>-session-<time>.json` in the `Downloads` folder of your home directory, or in the current directory without a `Downloads` folder |
| `--executable-path` | Optional. Starts the browser program at this path in place of the installed Chrome |
| `--browser-arg` | Optional, and you can give it more than once. Adds one argument to the browser, for example `--browser-arg --lang=de`. The command refuses an argument that holds the text `sandbox` or `single-process` |
| `--no-device-bound-sessions` | Optional. Turns off device-bound session credentials (DBSC) in the login browser. [Device-bound sessions](../guides/browser-adapter.md#device-bound-sessions) states when to use it |
| `--cdp-url` | Optional. Connects to a Chrome that you started, and starts no browser. Give the `http` address of its debugging port on `localhost`, `127.0.0.1` or `[::1]`, for example `http://127.0.0.1:9222`. A `ws` address must be the full `ws://…/devtools/browser/<id>` address that Chrome prints. Do not use it together with `--executable-path`, `--browser-arg` or `--no-device-bound-sessions`. [Use a browser that you started](#use-a-browser-that-you-started) states the steps |

The command needs `--ticket`. Without it, the command prints the usage and exits with
`2`. The command reads no configuration file and no environment variable, except
`PATH` and the folders of the system to find Chrome.

The command checks the ticket before it starts the browser:

- The ticket has a checksum. A cut or changed copy fails with the message
  `The ticket is not complete, or it changed.`
- A public key that is not valid fails with a message that states the expected form:
  59 base64url characters of an X25519 SPKI key.
- An expired ticket fails before the sign-in. The message states the expiry.

Only these flags choose the login browser and its arguments. The ticket cannot choose
them, because the instance is a different computer. The options apply only to this
command. The login view of the console uses the browser of the browser worker.

## The login browser

The command starts the installed Google Chrome or Chromium as a normal process. It
does not use the browser start of `playwright-core`, because some sign-in pages refuse
a browser that `playwright-core` starts. The command looks for the browser in these
places:

| System | The places |
| --- | --- |
| Linux | `google-chrome`, `google-chrome-stable`, `chromium` and `chromium-browser` in each directory of `PATH` |
| macOS | `Google Chrome.app` and `Chromium.app` in `/Applications` and in `~/Applications` |
| Windows | `Google\Chrome\Application\chrome.exe` and `Chromium\Application\chrome.exe` in `%ProgramFiles%`, `%ProgramFiles(x86)%` and `%LocalAppData%` |

If the command finds no browser, it shows an error and exits with `1`. Then give the
path of the browser with `--executable-path`, or use `--cdp-url`.

The command gives these arguments to the browser:

- `--user-data-dir` with a new, temporary profile directory;
- `--remote-debugging-port=0`, so the browser chooses a free port on `127.0.0.1`;
- `--no-first-run`, `--no-default-browser-check`, `--password-store=basic` and
  `--use-mock-keychain`, so the new profile needs no setup and no keyring;
- each `--browser-arg`.

The command connects to the debugging port over CDP, and opens the login page. Any
program on your computer can control the browser while its debugging port is open. So
the port stays open only for the time of the login. At the end, the command closes
the browser and deletes the profile. It does this also after an error, and after
Ctrl+C, `SIGTERM` or `SIGHUP`. A second Ctrl+C ends the command at once.

Chromium uses only the last `--disable-features` argument. With
`--no-device-bound-sessions`, the command merges each `--disable-features` list into
one argument with the DBSC features. The command adds no other argument.

## The Chromium sandbox

The command starts each browser with the Chromium sandbox. The login browser can open
any page, so the sandbox keeps a page away from the rest of your computer.

- The command refuses a `--browser-arg` that holds the text `sandbox` or
  `single-process`, for example `--no-sandbox` or `--single-process`. Such an argument can turn off a part
  of the sandbox. The command then exits with `2`.
- If the browser cannot start with the sandbox, the command shows an error and exits
  with `1`. It does not start the browser without the sandbox.

These limits apply on each system:

| System | The sandbox |
| --- | --- |
| Ubuntu 23.10 and later | AppArmor can block the sandbox of a Chromium without an AppArmor profile, so the command shows the sandbox error. Install Google Chrome, because Google Chrome installs its own AppArmor profile. Or add an AppArmor profile for the browser, as [the Chromium documentation](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md) states |
| Other Linux systems | The sandbox needs unprivileged user namespaces or the setuid sandbox helper. A container often has neither. Run the command on the computer itself |
| macOS and Windows | Chromium uses its sandbox without a setup. The project did not test the command on these systems |

A snap Chromium on Ubuntu has its own `/tmp` directory. The command then cannot delete
the profile in it, and the snap keeps the profile until the next restart. Use Google
Chrome on Ubuntu.

## Use a browser that you started

In a special case, start Chrome yourself, and give its debugging address to the command
with `--cdp-url`. For example, use a browser that the command does not find, or a
browser with a setting that no argument gives.

Any program on your computer can control the browser while its debugging port is open.
So follow these rules:

- Start Chrome with a new, empty profile directory. Do not use the profile of your
  daily work.
- Close that Chrome after the sign-in.
- Give only an address on this computer. The command refuses each other host.

1. Start Chrome with a debugging port and a new profile directory:

   ```sh
   google-chrome --remote-debugging-port=9222 --user-data-dir="$(mktemp -d)"
   ```

2. Copy the command from the console. Add `--cdp-url` to it:

   ```sh
   npx -y @zelkovajs/adapter-browser@<version> login --ticket zks1_… \
     --cdp-url http://127.0.0.1:9222
   ```

3. Sign in on the page that the command opens. Then press Enter in the terminal.
4. Close Chrome. Delete the profile directory.

The command opens a new browser context in that Chrome, as `browser.newContext()` of
`playwright-core` does. The new context is a separate window, like a private window.
It does not share cookies or storage with the default profile of the browser. The
command reads the session only from its own context, and keeps only the allowed
origins. At the end, the command closes its own context and disconnects. Chrome stays
open.

`playwright-core` attaches to the open pages of the browser at the connection. The
command does not read or change those pages.

Chrome listens on `127.0.0.1` by default. So use `127.0.0.1` or `localhost` in the
address, not `[::1]`.

The command does not start the browser, so it cannot turn off device-bound session
credentials (DBSC). If the session on the browser worker ends after a short time,
start Chrome with
`--disable-features=EnableBoundSessionCredentials,DeviceBoundSessions`. [Device-bound
sessions](../guides/browser-adapter.md#device-bound-sessions) states the reason.

## What the command prints

- The standard error holds the prompts and each error.
- The standard output holds one line with the path of the file. The line tells you to
  drop the file into the dialog of the console.
- No line holds a cookie or a storage value.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The command wrote the file. |
| `1` | An error: a ticket that is not valid or that expired, a file that exists, no installed browser, a browser that does not start, a `--cdp-url` that is not on this computer, or no browser at the `--cdp-url`. |
| `2` | The arguments are not valid. The command prints the usage, or the error of a refused `--browser-arg`. |
