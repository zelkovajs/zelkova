# @zelkovajs/cli

The `zelkova` command for Zelkova, a framework for AI agent workflows. It runs an
instance, checks the application, shows the configuration, applies the migrations, and
creates the first owner.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

Zelkova needs Node.js 24 or later and PostgreSQL 16 or later. Install the command in
the project of the application:

    npm install @zelkovajs/cli
    npm install @zelkovajs/core zod

The container image runs the command, so install it as a dependency, not as a dev
dependency.

## Commands

| Command | What it does |
| --- | --- |
| `zelkova dev [--src <dir>] [--entry <file>]` | Runs the application from source, and restarts it on each change |
| `zelkova start [--entry <file>]` | Runs the built application |
| `zelkova check [--entry <file>]` | Runs the startup checks that need no database, for CI. If a bootstrap variable is set, it also checks each bootstrap variable. It exits with the code 2 if it finds a problem |
| `zelkova config` | Prints each configuration value in effect and its source: the default, the file or the environment. It prints `<secret>` in place of each secret value |
| `zelkova migrate [--status]` | Applies the migrations, or lists them |
| `zelkova keys rewrap` | Wraps each data key with a new master key. No encrypted row changes. `zelkova keys rewrap --help` states how to give the old key and the new key |
| `zelkova accounts create-owner --email <e> --name <n> [--role <name>]...` | Creates the first owner, or a recovery owner, with application roles from the roles file |
| `zelkova accounts reset-factors --email <e>` | Issues a new invitation for an active person. Its acceptance deletes the passkeys and the TOTP of the account |

`zelkova --help` prints the full list.

## First run

1. Set `ZELKOVA_DATABASE_URL` to the PostgreSQL database of the instance.
2. Run `zelkova dev` in the project.
3. Open the URL that the command prints, and set the password of the first owner.
4. Sign in to the console at `http://localhost:8080/sign-in`.

At the first start, `zelkova dev` creates a development master key in
`.zelkova/dev.key`. Do not use that key in production.

## Change the master key

1. Keep the old key in `ZELKOVA_MASTER_KEY_PROVIDER`, `ZELKOVA_MASTER_KEY` and `ZELKOVA_MASTER_KEY_REF`.
2. Put the new key in `ZELKOVA_NEW_MASTER_KEY_PROVIDER`, `ZELKOVA_NEW_MASTER_KEY` and `ZELKOVA_NEW_MASTER_KEY_REF`.
3. Run `zelkova keys rewrap`.
4. Put the new key in the `ZELKOVA_MASTER_KEY` variables of each instance.
5. Restart each instance.

The command changes all the data keys in one transaction. If it fails, each data key
stays as it was.

`docs/milestones/1-first-run.md` in the repository gives the full steps with the
example project.

## Documentation

The documentation website is at <https://zelkovajs.com/>.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
