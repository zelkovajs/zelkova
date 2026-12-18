# The zelkova-browser command

The package `@zelkovajs/adapter-browser` gives the command `zelkova-browser`. It has
one subcommand, `login`. [Automate a website](../guides/browser-adapter.md#log-in-with-the-command-line)
states the steps of a login.

```sh
zelkova-browser login <connection> --url <instance URL> [--identity-proxy]
```

| Argument | What it does |
| --- | --- |
| `<connection>` | The name of the browser connection, for example `portal` |
| `--url` | The public URL of the instance. Use `https`. Plain `http` works only for `localhost`, `127.0.0.1` and `[::1]` |
| `--identity-proxy` | Optional. Opens the instance URL first, for a sign-in to an identity proxy in front of the instance. The command then sends the cookies of that sign-in only to the instance URL |

The command reads no configuration file and no environment variable. It asks for the
upload code on the standard input. On a terminal, the command does not show the code.
The command does not follow a redirect of the instance, because the code goes only to
the instance URL.

The command opens a headed Chromium of `playwright-core` 1.65. If Chromium is not on
the computer, run `npx playwright-core@1.65 install chromium` first. In a pnpm project,
run `pnpm dlx playwright-core@1.65 install chromium`. A different version of
`playwright-core` installs a different Chromium build. If Chromium does not start, the
error of the command states the two install commands.

## What the command prints

- The standard error holds the prompts and each error.
- The standard output holds one line with the new status, for example
  `The status of portal is active.`
- No line holds a cookie, a storage value, a proxy cookie or the upload code.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The instance saved the session. |
| `1` | An error: a refused code, a connection that the code no longer declares, a session that failed the check, or no connection to the instance. |
| `2` | The arguments are not valid. The command prints the usage. |
