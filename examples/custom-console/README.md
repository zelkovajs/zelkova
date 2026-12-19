# Example: a custom console

This example shows a console that an application builds itself. The web server
serves it in place of the built-in console. The guide
[Build a custom console](https://zelkovajs.com/guides/custom-console) states the
contract that a custom console follows.

The console is small. It has five pages, and it uses no framework.

| Page | What it does |
| --- | --- |
| `/sign-in` | Signs the person in with `POST /auth/sign-in/email`, and asks for the code of the authenticator app if the account has two-factor sign-in. Then it opens the `return` path if the path is safe, else `/` |
| `/invite/<token>` | Shows the invitation, and sets the password with `POST /auth/invite/<token>` |
| `/enroll` | An owner or an administrator with no second factor adds an authenticator app with `POST /auth/enroll/totp` and `POST /auth/enroll/totp/verify`. The page shows the key as text |
| `/` | Shows the signed-in person and each workflow that the person can start. A form starts a run with `POST /v1/workflows/<name>/runs` |
| `/runs/<id>` | Waits on `GET /v1/runs/<id>?wait=30&status=<status>` until the run finishes. Then it shows the result as text |

The console calls only `/auth` and `/v1` on its own origin, with the session cookie.
It keeps no token. It loads each script and each stylesheet from its own origin, so
the default Content-Security-Policy applies without a change.

## Files

| File | What it holds |
| --- | --- |
| `console/index.html`, `console/src/` | The console. `console/src/api.ts` holds the API client, and it uses the types from `@zelkovajs/core/contracts` |
| `console/vite.config.ts` | The build and the dev server. `pnpm build` writes the files to `console/dist` |
| `zelkova.config.ts` | The setting `console.root: 'console/dist'`, which tells the web server to serve the files |
| `src/` | The application: the `greeting` workflow and the role `greeter` |
| `test/console.browser.test.ts` | The test. It builds the console, starts the application with `startTestInstance` from `@zelkovajs/core/testing` and drives the console in Chromium |
| `test/dev-proxy.browser.test.ts` | The test of the dev server. It drives the console through the proxy of `console/vite.config.ts` |

## Run the example

You need a PostgreSQL database for the system store of Zelkova. Run these commands in
`examples/custom-console`:

    pnpm build
    export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@localhost:5432/zelkova_dev
    pnpm exec zelkova dev

If `console/dist` holds no `index.html`, startup stops at step 1. So build the console
before you start the instance.

`zelkova dev` applies the migrations, and it prints an invitation URL for the first
owner. The owner needs the role `greeter` to start the `greeting` workflow. So keep
`zelkova dev` running, and run these commands in a second terminal:

    export ZELKOVA_DATABASE_URL=postgres://<user>:<password>@localhost:5432/zelkova_dev
    export ZELKOVA_MASTER_KEY=$(cat .zelkova/dev.key)
    pnpm exec zelkova accounts create-owner --email owner@example.com --name Owner \
      --role greeter

1. Open the new invitation URL in a browser. The example console shows the page.
2. Choose a password. An owner needs a second factor, so the console opens `/enroll`.
3. Type the password again. Add the key to your authenticator app, and type the code
   from the app. The console then shows the workflows.
4. In the input field of `greeting`, give `{ "name": "Ada" }`.
5. Click `Start greeting`. The run page shows `{ "message": "Hello, Ada." }`.

## Develop with the Vite dev server

The Vite dev server reloads the console after each change. Its proxy sends `/v1` and
`/auth` to the instance at `http://localhost:8080`. The variable
`ZELKOVA_INSTANCE_URL` sets a different address.

The instance refuses a write from an origin that it does not know. So add the origin
of the dev server when you start the instance:

    export ZELKOVA__SERVER__ALLOWED_ORIGINS=http://localhost:5173
    pnpm exec zelkova dev

Then run `pnpm dev:console` in a second terminal. Open the console at
`http://localhost:5173`. For an invitation URL, change the port in the URL from
`8080` to `5173`.

## Run the test

The test needs no database server and no model. Install Chromium once on a new
machine: `pnpm exec playwright install chromium`. Then run the test from the root of
the repository:

    pnpm exec vitest run examples/custom-console
