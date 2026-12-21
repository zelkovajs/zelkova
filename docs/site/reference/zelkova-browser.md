# The zelkova-browser command

The package `@zelkovajs/adapter-browser` gives the command `zelkova-browser`. It has
one subcommand, `login`. [Automate a website](../guides/browser-adapter.md#log-in-with-the-command-line)
states the steps of a login.

```sh
zelkova-browser login <connection> --url <instance URL> [--identity-proxy]
  [--channel <channel> | --executable-path <path>] [--browser-arg <argument>]...
  [--no-device-bound-sessions] [--cdp-url <address>]

zelkova-browser login <connection> --url <instance URL> --session-file <path>
  --public-key <key> --login-url <URL> --origin <origin>... [the browser flags above]
```

The second form writes an encrypted session file and sends no request to the
instance. The console gives the full command line. [Log in with a session
file](../guides/browser-adapter.md#log-in-with-a-session-file) states the steps.

| Argument | What it does |
| --- | --- |
| `<connection>` | The name of the browser connection, for example `portal` |
| `--url` | The public URL of the instance. Use `https`. Plain `http` works only for `localhost`, `127.0.0.1` and `[::1]` |
| `--identity-proxy` | Optional. Opens the instance URL first, for a sign-in to an identity proxy in front of the instance. The command then sends the cookies of that sign-in only to the instance URL |
| `--channel` | Optional. Uses an installed browser in place of the Chromium of `playwright-core`, for example `chrome` for Google Chrome. The command gives the value to `playwright-core` |
| `--executable-path` | Optional. Uses the browser program at this path. Do not use it together with `--channel` |
| `--browser-arg` | Optional, and you can give it more than once. Adds one launch argument to the browser, for example `--browser-arg --lang=de`. The command refuses an argument that holds the text `sandbox` or `single-process` |
| `--no-device-bound-sessions` | Optional. Turns off device-bound session credentials (DBSC) in the login browser. [Device-bound sessions](../guides/browser-adapter.md#device-bound-sessions) states when to use it |
| `--cdp-url` | Optional. Connects to a Chrome that you started, and starts no browser. Give the `http` address of its debugging port on `localhost`, `127.0.0.1` or `[::1]`, for example `http://127.0.0.1:9222`. A `ws` address must be the full `ws://…/devtools/browser/<id>` address that Chrome prints. Do not use it together with `--channel`, `--executable-path`, `--browser-arg` or `--no-device-bound-sessions`. [Use a browser that you started](#use-a-browser-that-you-started) states the steps |
| `--session-file` | The session file mode. The path of the new file. The command refuses a path that exists |
| `--public-key` | The session file mode. The one-time public key of the instance, from the console |
| `--login-url` | The session file mode. The login address of the connection. It must be on one of the origins |
| `--origin` | The session file mode, one or more times. An allowed origin of the connection. The file holds only the state of these origins |

The session file mode needs each of its four flags. It does not take `--identity-proxy`.

The command reads no configuration file and no environment variable. Without
`--session-file`, it asks for the upload code on the standard input. On a terminal, the command does not show the code.
The command does not follow a redirect of the instance, because the code goes only to
the instance URL.

Only these flags choose the login browser and its arguments. The instance cannot
choose them, because the instance is a different computer. The options apply only to
this command. The login view of the console uses the browser of the browser worker.

Chromium uses only the last `--disable-features` argument and the last
`--enable-features` argument. So the command merges the lists of each name into one
argument. The merged lists also hold the features of `playwright-core`. The command
adds no other argument.

## The Chromium sandbox

The command starts each browser with the Chromium sandbox. This applies also to
`--channel` and `--executable-path`. The login browser can open any page, so the
sandbox keeps a page away from the rest of your computer.

- The command refuses a `--browser-arg` that holds the text `sandbox` or
  `single-process`, for example `--no-sandbox` or `--single-process`. Such an argument can turn off a part
  of the sandbox. The command then exits with `2`.
- If the browser cannot start with the sandbox, the command shows an error and exits
  with `1`. It does not start the browser without the sandbox.

These limits apply on each system:

| System | The sandbox |
| --- | --- |
| Ubuntu 23.10 and later | AppArmor blocks the sandbox of the Chromium of `playwright-core`, so the command shows the sandbox error. Install Google Chrome and add `--channel chrome`, because Google Chrome installs its own AppArmor profile. Or add an AppArmor profile for the Chromium of `playwright-core`, as [the Chromium documentation](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md) states |
| Other Linux systems | The sandbox needs unprivileged user namespaces or the setuid sandbox helper. A container often has neither. Run the command on the computer itself |
| macOS and Windows | Chromium uses its sandbox without a setup. The project did not test the command on these systems |

By default, the command opens a headed Chromium of `playwright-core` 1.65. If Chromium is not on
the computer, run `npx playwright-core@1.65 install chromium` first. In a pnpm project,
run `pnpm dlx playwright-core@1.65 install chromium`. A different version of
`playwright-core` installs a different Chromium build. If Chromium does not start, the
error of the command states the two install commands.

## Use a browser that you started

Some sites, for example Google, refuse a sign-in in a browser that `playwright-core`
starts. This also applies to `--channel chrome`. For such a site, start Chrome
yourself, and give its debugging address to the command with `--cdp-url`. The flag
works in both forms of the command.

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

2. Run the command with `--cdp-url`:

   ```sh
   zelkova-browser login portal --url https://zelkova.example.com --cdp-url http://127.0.0.1:9222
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
- The standard output holds one line with the new status, for example
  `The status of portal is active.`
- In the session file mode, the standard output holds one line with the path of the
  file. The line tells you to delete the file after the upload.
- No line holds a cookie, a storage value, a proxy cookie or the upload code.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The instance saved the session. In the session file mode, the command wrote the file. |
| `1` | An error: a browser that does not start, a `--cdp-url` that is not on this computer, no browser at the `--cdp-url`, a refused code, a connection that the code no longer declares, a session that failed the check, or no connection to the instance. |
| `2` | The arguments are not valid. The command prints the usage, or the error of a refused `--browser-arg`. |
