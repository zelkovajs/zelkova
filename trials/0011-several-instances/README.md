# Trial 0011: several instances on one PostgreSQL server

This trial does the steps of issue #611. `docs/decisions/0011-several-instances.md`
holds the results.

- `trial.mjs` runs the five steps of the issue, one after the other.
- `instance.mjs` is the entry file of each instance. `zelkova start --entry instance.mjs`
  runs it, and `zelkova migrate --entry instance.mjs` reads its workflows.

The trial uses no model, no adapter and no secret. The master key is 32 random bytes
for the `env` provider, new at each run. Each instance has its own
`ZELKOVA_INSTANCE_ID`. A small control server in each instance starts the runs and
answers the waits, on 127.0.0.1 only. So the trial needs no credential for the HTTP
API.

## Run the trial

You need Node.js 24 or later, pnpm and Docker. The trial uses the built packages of
this repository. It has no `package.json` of its own. Run the first two commands at
the root of the repository.

    pnpm install --frozen-lockfile
    pnpm build

Then run the trial in this directory, `trials/0011-several-instances`:

    docker pull postgres:17-alpine
    node trial.mjs 2>&1 | tee trial.log

The full run takes about ten minutes. `--quick` leaves out step 1b, the run with
the default runtime settings. `--only <n>` runs one step.

Each line starts with `PASS`, `FAIL`, `GAP` or `INFO`. A `GAP` line names a rule of
SPECS.md that the trial found broken, and the issue that fixes it. A `GAP` line is not
a failure of the trial. The last line is `RESULT: all checks passed`, or the number of
`FAIL` lines.

The script writes the log of each instance and each `zelkova migrate` command to
`logs/`. `.gitignore` keeps `logs/` and each `*.log` file out of git.

## What the trial starts

- One container, `trial-0011-pg`, from `postgres:17-alpine`. Its port binds
  `127.0.0.1:55411` only. Each step makes its own database in it.
- Each instance is a `zelkova start` process. Its web server listens on a port from
  18111, and its control server on that port plus 100.

At the end, the script stops each process with `SIGKILL`. Then it removes the
container and its volume. If the script stops before its end, remove them yourself:

    docker rm -f -v trial-0011-pg
    pkill -f 'trials/0011-several-instances/instance.mjs'

Then check that nothing remains:

    docker ps -a --filter name=trial-0011
    ps aux | grep '[i]nstance.mjs'
