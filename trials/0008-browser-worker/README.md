# Trial 0008: the browser worker and the login view

This trial does the checks of issue #407. `docs/decisions/0008-browser-worker-and-login-view.md`
holds the results.

- `worker.mjs` does checks 1 to 5 and 9 against `run-server` in the official Playwright
  image.
- `screencast.mjs` does checks 6 and 7: the CDP screencast, the input relay and the
  transport between the console and the core.
- `relogin.mjs` does check 8 on DBOS 5.7.0 on PGlite and on a small in-memory engine.
- `steel.mjs` does check 10 with Steel Browser.
- `checks.mjs` runs the four scripts, one after the other.
- `site.mjs` is the test site. It serves three origins on `localhost`:
  `portal.localhost`, `sso.localhost` and `other.localhost`.
- `filter-proxy.mjs` is the filter proxy of check 5. It runs in the worker container.
- `gate.mjs` is the gate of check 3. It runs in the worker container, in front of
  `run-server`.
- `lib.mjs` holds the report lines and the Docker parts.

The trial uses no real website and no real account. Each container of the trial has a
name that starts with `trial-0008-`. Each script removes its containers at the end.

## Run the automated checks

You need Node.js 24 or later, pnpm and Docker. The trial has its own `package.json` and
its own lockfile, outside the pnpm workspace. Run each command below in this
directory, `trials/0008-browser-worker`.

    pnpm install --ignore-workspace --frozen-lockfile
    docker pull mcr.microsoft.com/playwright:v1.65.1-noble
    docker pull ghcr.io/steel-dev/steel-browser:latest
    node checks.mjs 2>&1 | tee checks.log

`screencast.mjs` also needs Chromium for `playwright-core` 1.65.1 on this computer. It
plays the person who opens the login view. If it is not there, install it:

    npx playwright-core@1.65.1 install chromium

Each script prints one `PASS`, `FAIL` or `INFO` line for each result. The last line is
`RESULT: all scripts passed`, or the number of failed scripts. `.gitignore` keeps each
`*.log` file out of git.

The worker of `worker.mjs` and `screencast.mjs` uses the host network of Docker, so its
browser reaches the test site on `localhost`. Its ports bind `127.0.0.1` only. Steel
Browser runs on the default bridge network. Its ports bind `127.0.0.1` of the host,
and its browser reaches the test site through `host.docker.internal`.

Part 1 of `worker.mjs` runs `npx -y playwright-core@<version>` in the container. That
part needs the npm registry.

## The manual part of check 6

A script cannot say how the delay feels to a person. It also cannot type with a real
Korean input method. A person does these steps once.

1. Run `node screencast.mjs --manual`. The script prints two URLs.
2. Open the URL with `t=ws` in Chrome or Firefox on the same computer.
3. Click the screen. Type `hello` with the keyboard.
4. Switch to a Korean input method. Type `안녕하세요` with it.
5. Select the text in the field with the mouse. Paste a text with Ctrl+V.
6. Write down if the delay was easy to work with, and if the Korean text was right.
7. Do steps 2 to 6 again with the URL with `t=sse`.
8. Press Ctrl+C in the terminal.

The view takes the keys in a hidden textarea. During an input method composition, the
view sends no key. At the end of the composition, it sends the text with
`Input.insertText`. A paste in the view also goes as text, because the worker has its
own clipboard.
