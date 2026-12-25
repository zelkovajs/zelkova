# Releasing to npm

This page states how a release of Zelkova goes to the public npm registry.
`docs/agents/releases.md` states the steps on GitHub: the release pull request, the
merge commit, the tag and the GitHub release.

After the release pull request merges, `.github/workflows/release-tag.yml` creates the
tag and the GitHub release. Then it starts `.github/workflows/release.yml` on the tag. A
`v*` tag that a person pushes also starts `release.yml`. It has three jobs:

| Job | What it does | When it runs |
| --- | --- | --- |
| `Pack` | Checks that the tag commit is on `main` and that each package has the version of the tag. It checks the licences of the dependencies. Then it builds, typechecks, lints, tests and packs the 13 packages. It also builds the browser worker image and runs the image tests of `packages/adapter-browser/test/worker.test.ts`. If a test fails, the job stops, and the release stages no package. It keeps the tarballs as the artifact `npm-tarballs` for 30 days. | At each `v*` tag, and at each manual run |
| `Test the browser worker image on arm64` | Builds the browser worker image on an `ubuntu-24.04-arm` runner and runs the same image tests. It packs nothing and stages nothing. If a test fails, the release stages no package. | At each `v*` tag, and at each manual run |
| `Stage on npm` | Stages each tarball on npm with trusted publishing (OIDC). It stores no npm token. It skips a package that npm does not have. | At a `v*` tag, if the repository variable `NPM_TRUSTED_PUBLISHING` is `true` |

A staged version is not public. A maintainer approves it on npmjs.com with 2FA, and
then npm publishes it. The workflow cannot publish a package without that approval.

The repository is private, so npm makes no provenance for the packages. If the
repository becomes public, npm makes provenance for each trusted publish.

## The dependencies between the packages

A package of Zelkova can need a different package of the same release. This table
shows each such dependency.

| Package | Needs at run time |
| --- | --- |
| `@zelkovajs/adapter-kit` | No other Zelkova package |
| `@zelkovajs/core` | `@zelkovajs/adapter-kit` |
| `@zelkovajs/cli` | `@zelkovajs/core` |
| `@zelkovajs/adapter-postgres`, `adapter-http`, `adapter-gdrive`, `adapter-browser`, `model-anthropic`, `model-openai`, `key-gcp-kms`, `secrets-op` | `@zelkovajs/adapter-kit`, as a peer dependency |
| `@zelkovajs/adapter-slack` | `@zelkovajs/adapter-kit` |
| `create-zelkova` | No other Zelkova package. It writes the versions into a new project. |

So npm must have the adapter kit before each other package of the release. Approve
`@zelkovajs/adapter-kit` first, then `@zelkovajs/core`, then the other packages. Until
npm has the kit, `npm install` of the core of that release fails. `npm publish` does
not check the dependencies, so the order of a first publish has no effect.

From `0.9.0`, the four adapter packages do not depend on `@zelkovajs/core`. Issue
#472 moved their contracts into the adapter kit.

## What you need

- An npm account with 2FA, and write access to the npm organization `zelkovajs`.
- npm 11.15.0 or later on your computer: `npm install -g npm@latest`.
- The GitHub CLI, `gh`, signed in to an account with access to `zelkovajs/zelkova`.

## The first publish of a new package

npm sets up a trusted publisher only for a package that already exists. So a
maintainer publishes the first version of each new package from a computer. The
first release, `v0.1.0`, needs these steps for all 16 packages.

1. Do the GitHub steps of the release. Keep `NPM_TRUSTED_PUBLISHING`
   unset, so the `Stage on npm` job does not run.
2. Wait for the `Pack` job of the tag to pass.
3. Download its tarballs into an empty folder:

       gh run download <run-id> --repo zelkovajs/zelkova --name npm-tarballs --dir tarballs

4. Sign in to npm: `npm login`.
5. Publish each tarball. Run the loop in a terminal, because npm asks for 2FA at each
   publish:

       for t in ./tarballs/*.tgz; do npm publish "$t" --access public; done

6. Check that npm has each package: `npm view @zelkovajs/core version`.

Start each tarball path with `./`. Without it, npm reads `tarballs/<file>.tgz` as a
GitHub shorthand, `owner/repo`, and it publishes nothing.

Without a terminal, npm stops with the error `EOTP` and publishes nothing. So an agent
shell cannot run step 5.

A new package can answer 404 on `npm view` for a few minutes after the publish. In
the `v0.1.0` release, all 16 packages answered after about two minutes. If a package
still answers 404, `npm access list packages zelkovajs` shows whether npm has it.

If a package fails in step 5, publish only the failed tarballs again. npm refuses a
version that it already has, so a second run of the whole loop prints an error for
each package that it published before.

## A new package between two releases

The `Stage on npm` job cannot stage a package that npm does not have. So publish the
first version of each new package from a computer before the next release. Then the
release stages all the packages as normal. If the new package needs the next version
of `@zelkovajs/core`, use the steps of the next section instead.

The condition: the new package must use only the `@zelkovajs/*` API of the version on
npm. Each new package gets the version of the root `package.json`, and its
`@zelkovajs/*` dependencies resolve to that version on npm.

1. Fetch `origin`, and check out `origin/staging` after the merge of the new package.
2. Build the workspace: `pnpm install` and `pnpm build`.
3. Pack the new package into an empty folder:

       (cd packages/<package> && pnpm pack --pack-destination <folder>)

4. In `<folder>`, publish the tarball. npm asks for 2FA:

       npm publish ./<package>-<version>.tgz --access public

5. If the package has no scope, give the `developers` team write access to it:

       npm access grant read-write zelkovajs:developers <package>

6. Add its trusted publisher with the call in the next section.
7. On npmjs.com, turn on "Require two-factor authentication and disallow tokens" for
   the package.

If step 5 or step 6 answers 404, wait two minutes and do the step again. npm shows a
new package after a short delay.

A package without a scope goes to the account of the maintainer, not to the
organization `zelkovajs`. Step 5 gives the organization write access.
`create-zelkova` has no scope, because `npm create zelkova` runs the package
`create-zelkova`.

`create-zelkova@0.1.0` used these steps. It came from `staging` at `0792645`, after
`v0.1.0`. So the GitHub release `v0.1.0` does not list it.

`@zelkovajs/adapter-http` (issue #302) is new after `v0.5.0`. It uses only API of
`@zelkovajs/core/contracts` that `0.5.0` has, so these steps can publish it. But the
user chose the steps of the next section for it. So its first version is `0.6.0`, and
the release `v0.6.0` skips it in the `Stage on npm` job.

`@zelkovajs/adapter-kit` (issue #397) and `@zelkovajs/adapter-slack` (issue #398) are
new after `v0.7.0`. Nobody published them before the release `v0.8.0`. So the
`Stage on npm` job of `v0.8.0` skipped both packages. After the job, a maintainer
published the first version `0.8.0` of each package by hand, the adapter kit first.
Then the maintainer added a trusted publisher to each package. From the next release,
the `Stage on npm` job stages both packages.

## A new package that needs the same release of the core

Some new packages use API of `@zelkovajs/core` that the version on npm does not have.
The steps of the previous section cannot publish such a package before the release.
`@zelkovajs/adapter-gdrive` (issue #232) is such a package. It uses `StorageAdapter`
of `@zelkovajs/core/contracts`, and `0.4.0` does not have it.

The `Stage on npm` job asks npm for each package before it stages it. If npm answers
404, the job skips the package and stages the other packages. The job log then shows
a warning, and the job summary shows the package as "Skipped: not on npm". The skip
does not fail the job. The `npm-tarballs` artifact of the `Pack` job keeps the tarball
of the skipped package.

The user does these steps, in this order. Steps 3, 7, 8 and 9 need npm 2FA, so an
agent cannot do them.

1. Merge the release pull request, as normal. The workflow pushes the tag.
2. Wait for the `Pack` and `Stage on npm` jobs to pass. In the summary of
   `Stage on npm`, find the skipped package.
3. Approve the staged versions of the release on npmjs.com, with
   `@zelkovajs/adapter-kit` first and `@zelkovajs/core` second. The section "A later release" states how.
4. Check that npm has the new core: `npm view @zelkovajs/core version`.
5. Download the tarballs of the `Pack` job of the tag into an empty folder:

       gh run download <run-id> --repo zelkovajs/zelkova --name npm-tarballs --dir tarballs

6. Sign in to npm: `npm login`.
7. Publish only the tarball of the skipped package. npm asks for 2FA:

       npm publish ./tarballs/zelkovajs-adapter-gdrive-<version>.tgz --access public

8. Turn on 2FA for the new package. Step 4 of "Set up the trusted publishers" states
   how.
9. Before the merge of the next release pull request, add the trusted publisher of the new
   package. Step 1 of "Set up the trusted publishers" states how. Do it for that
   package only.

`@zelkovajs/key-gcp-kms` (issue #486) is also such a package. It is new after `v0.8.0`.
The core of `0.8.0` does not know the provider `gcp-kms`, and the adapter kit of `0.8.0`
has no `KeyProvider`. So publish its first version with these steps at the next
release. In step 7, publish `./tarballs/zelkovajs-key-gcp-kms-<version>.tgz`.

`@zelkovajs/model-openai` (issue #488) is also such a package. It is new after `v0.8.0`.
It imports `@zelkovajs/adapter-kit/contracts`, and the adapter kit of `0.8.0` has no
such entry point. So publish its first version with these steps at the next release.
In step 7, publish `./tarballs/zelkovajs-model-openai-<version>.tgz` too.

`@zelkovajs/secrets-op` (issue #500) is also such a package. It is new after
`v0.8.0`. It imports `SecretStoreModule` of `@zelkovajs/adapter-kit/contracts`, and the
adapter kit of `0.8.0` does not have it. So publish its first version with these steps
at the next release. In step 7, publish
`./tarballs/zelkovajs-secrets-op-<version>.tgz` too.

`@zelkovajs/adapter-browser` (issue #410) is also such a package. It is new after
`v0.8.0`. It imports `filterStorageState` of `@zelkovajs/adapter-kit/contracts`, and
the adapter kit of `0.8.0` does not have it. So publish its first version with these
steps at the next release. In step 7, publish
`./tarballs/zelkovajs-adapter-browser-<version>.tgz` too.

Approve the core before step 7. The new package depends on the same version of the
core. If you publish it first, `npm install` of the new package fails until npm has
that core.

After step 7, npm has the package. So the next release does not skip it, and the
job stages it with trusted publishing. Without a trusted publisher, that stage fails
with `E401`, and the job fails.

Do step 9 only when the next release is ready. npm expires a new trusted publisher
after about 48 hours without a publish from the workflow.

## Set up the trusted publishers

Do these steps once, after the first publish. For each new package, do step 1 for that
package only.

`npm trust` needs your npm login and 2FA. npm asks for 2FA in the browser and waits
for your approval. So run `npm trust` in an interactive terminal. A tool that runs the
command with no terminal gets the error `EOTP`.

npm marks a new trusted publisher "Pending validation". The first publish from the
workflow validates it. If no such publish comes within about 48 hours, npm expires the
trusted publisher. The npm page states the deadline:

    Publish once before <date> to validate this configuration.

So add the trusted publishers only when a release is ready. Before the deadline, merge
the release pull request, or run the failed `Stage on npm` job again.

Each trusted publisher names the repository and the workflow file:
`zelkovajs/zelkova` and `release.yml`. If the name of the repository or of the
workflow file changes, change the trusted publisher of each package on npm. Do it
before the merge of the next release pull request. Otherwise, the `Stage on npm` job fails with
`E401` for each package. The section "`E401` from `Stage on npm`" states the fix.

1. Add a trusted publisher to each package. The loop reads the name of each package
   from its tarball, so it includes `create-zelkova`. Each call can stage only, not
   publish:

       for t in ./tarballs/*.tgz; do
         name=$(tar -xzOf "$t" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0)).name')
         npm trust github "$name" --repo zelkovajs/zelkova --file release.yml --allow-stage-publish --yes
         sleep 2
       done

   npm asks for 2FA at the first call. The next calls in the same 5 minutes need no
   2FA.
2. Check one package: `npm trust list @zelkovajs/core`.

   You can also check the status on npmjs.com. Open
   `https://www.npmjs.com/package/<name>/access`, and read the "Trusted Publisher"
   section. It shows `zelkovajs/zelkova`, `release.yml`, the permission
   `npm stage publish` and the status. After the first stage from the workflow, the
   status is no longer "Pending validation".
3. Set the repository variable:

       gh variable set NPM_TRUSTED_PUBLISHING --repo zelkovajs/zelkova --body true

4. On npmjs.com, open each package. Then select Settings, Publishing access, and
   "Require two-factor authentication and disallow tokens". Trusted publishing
   continues to work after this change.

## The packages that `0.3.0` removed

Up to `0.2.1`, Zelkova published 17 packages. From `0.3.0`, `@zelkovajs/core` holds
the code of 12 of them. Issue #216 states the reason.

The 12 packages stay on npm at their last version: `@zelkovajs/access`, `console`,
`contracts`, `data`, `identity`, `llm`, `logger`, `runtime`, `server`, `store`,
`testing` and `tools`. After the `0.3.0` release, a maintainer marks each one as
deprecated. Run the loop in a terminal, because npm asks for 2FA:

    for p in access console contracts data identity llm logger runtime server store testing tools; do
      npm deprecate "@zelkovajs/$p" "Use @zelkovajs/core 0.3.0 or later. Issue #216 folded this package into it."
    done

A release does not stage these packages, so their trusted publishers have no use.
Delete each one on npmjs.com, in the "Trusted Publisher" section of the package.

## The licence check

The script `scripts/check-licences` checks the licence of each dependency against an
allow-list. The script holds the allow-list, and its first comment states the rules. The
pre-push hook runs the script first in `CHECK_CMD`. The `Pack` job runs it before
`pnpm build`.

Run it by hand after `pnpm install`:

    node scripts/check-licences

If a package fails, the script prints its name, its version and its licence. It then
exits with code 1. If the licence field of the package is not an SPDX ID, read the
licence file of the package. If that file holds a licence of the allow-list, add an
entry to the exception list of the script. Otherwise, remove the dependency.

## Before the release pull request

The root `README.md` and the documentation website must describe the code of the
release. A note about a version or about `staging` can become wrong at the release.

1. Search the user documentation for such a note:

       grep -rnE 'staging|[0-9]+\.[0-9]+\.[0-9]+' README.md docs/site --include='*.md'

2. If a note becomes wrong at the release, change it on a task branch. Merge that
   branch into `staging` before the release pull request.

## The release notes

The body of the release pull request and the GitHub release hold the release notes.
`docs/agents/releases.md` states the four groups: breaking changes, added, changed
and fixed.

These rules apply to a breaking change to the four public interfaces: the `/v1` API,
the identity contract of a console, `@zelkovajs/core/contracts` and
`@zelkovajs/adapter-kit/contracts`. Before 1.0, a minor version can hold such a change,
and the release notes name each one. A patch version holds no breaking change. From
1.0, no breaking change comes inside one major version.

A breaking change removes or renames an endpoint, a page path, a field, a query value,
an error code or an exported name. A change to the type or the meaning of one of them
is also a breaking change. So is a new required input. An added endpoint, an added
optional input, an added response field and an added export are not breaking changes.

So before 1.0, start the notes with a group "Breaking changes" if the release holds
one. In that group, write one item for each change:

- the endpoint, page path, field, query value, error code or exported name that
  changed;
- what a client must change;
- the pull request of the change.

To find each change, read the diff since the last tag. The server holds `/v1`.
Identity holds `/auth` and the page paths of the identity contract.
`packages/core/src/exports/contracts.ts` states the modules of
`@zelkovajs/core/contracts`. `packages/adapter-kit/src/contracts.ts` states the modules
of `@zelkovajs/adapter-kit/contracts`:

    git diff <last-tag>..origin/staging -- packages/core/src/server \
      packages/core/src/identity packages/core/src/index.ts \
      packages/core/src/exports/contracts.ts packages/core/src/contracts \
      packages/core/src/data packages/core/src/llm packages/adapter-kit/src

If the release holds no breaking change, leave out the group. A patch release never
holds one.

### The secret store of milestone 7 (#499, #713)

The release after `v0.8.0` holds a breaking change: Zelkova reads each secret value
through a secret store adapter. The default store is `database`. It keeps each value
in the database, as `v0.8.0` did. Start its notes with these items under "Breaking
changes":

- `PUT /v1/admin/secrets/{name}`: with the default `database` store, the body is
  `{ "kind", "value" }`, as in `v0.8.0`, and a body with `ref` gets
  `400 invalid_input`. With each other store, the body is `{ "kind", "ref" }`, and a
  body with `value` gets `400 invalid_input`.
- `GET /v1/admin/secrets`: the body is `{ items, store }`. Each item has the new
  fields `ref`, `hasValue` and `lastRead`. `lastRead` holds `reason`, for example
  `data_key_lost`. No item has the kind `internal`.
- `POST /v1/admin/secrets/reload`: a new endpoint.
- `SecretStore` and `SecretKind` of the core: `put` takes `{ ref }` or `{ value }`, the kind
  `internal` is gone, and the methods `reload` and `onChange` are new. The internal
  keys moved to `SystemStore.internalKeys`.
- The setting `store.secretCacheTtl` is gone. The configuration check refuses it, so
  an operator removes it before the upgrade. The setting `store.secretCheckInterval`
  is new.
- `ZELKOVA_SECRET_STORE` selects the store: `database`, `env` or `1password`. The
  default is `database`, also in production. `zelkova dev` keeps `env` as its
  default. The `env` store does not start when `NODE_ENV` is `production`.
- With the `database` store, the upgrade copies no value and needs no window. With
  the `1password` store, the upgrade needs a short window. Between the rollout and the
  new references, each operation and each model call that needs a secret fails with
  `source_unavailable`. The guide "Deploy an instance", section "Upgrade from version
  0.8: the secret store", states the steps.

`@zelkovajs/adapter-kit/contracts` adds `SecretStoreAdapter` and `SecretStoreModule`,
and `@zelkovajs/adapter-kit/testing` adds `fakeSecretStore`. These go under "Added".

The table `secrets`, `zelkova secrets export` and `zelkova secrets purge` stay. The
`database` store uses the table, and the two commands move its values to a different
store.

### The chat notices of milestone 7 (#415)

The outbox has a new item kind, `notice`. Put these items in the notes of the release
that holds #415:

- Under "Added": the query value `kinds=notice` of `GET /v1/adapter/outbox`, the
  method `sendNotice` of `ConversationalAdapter`, and the types `RunOutboxItem` and
  `NoticeOutboxItem`. The Slack adapter sends the re-login notice as a direct message.
- Under "Breaking changes": `OutboxItem` is now the union
  `RunOutboxItem | NoticeOutboxItem`. TypeScript code that reads `thread` or `runId`
  of an `OutboxItem` must narrow it by `kind` first, or it does not compile. At run
  time, an adapter that does not send `kinds=notice` gets no notice item.
- The limit of a rolling restart: an older instance cannot decrypt a notice row. Its
  outbox read for that adapter fails with `internal`. The kit tries the read again,
  and a new instance answers it.

### The removal of the secret kind (#883)

A secret has no kind. Before 1.0, a minor version holds this change, so the release
that holds #883 is `0.13.0`. Put these items under "Breaking changes" in its notes:

- `PUT /v1/admin/secrets/{name}`: the body is `{ "value" }` or `{ "ref" }`. A body
  with `kind` gets `400 invalid_input`, so a client removes the field.
- `GET /v1/admin/secrets`: no item has the field `kind`.
- `SecretStore.put` of the core takes `(name, source, actor)`. The type `SecretKind` is
  gone.
- The admin log entries `secret.put` and `secret.delete` have no `secretKind` in
  `meta`.
- `zelkova secrets export` writes `{ "name", "value" }` on each line, with no `kind`.
- The console has no **Kind** field and no **Kind** column on the page **Secrets**.

The migration `202612210000_store_no-secret-kind` only drops `not null` from
`secrets.kind` and `secret_refs.kind`. So an instance of the version before still runs
during a rolling restart. A later release drops `secret_refs.kind` (#886).

Put the limits of a rolling restart in the notes too. The first limit applies to each
secret store:

- A new instance writes each new secret reference with no kind. The console of an older
  instance cannot show the page **Secrets** after that, and its **Change** action gets
  `400 invalid_input`.

The other limits apply only to the `database` secret store:

- A new instance writes each new secret value with no kind. An older instance filters
  with `kind <> 'internal'`, so it does not find that value. Its read gives
  `not_found`, and its put of the same name gives `conflict`.
- A delete on an older instance keeps that value in the table `secrets`. The next
  `zelkova migrate` then adds the deleted secret back.
- So do not put or delete a secret until each instance runs the new version.

### The drop of `secret_refs.kind` (#886)

The migration `202612220000_store_drop-secret-refs-kind` drops the column
`secret_refs.kind`. No code of `0.13.0` reads or writes that column. So a rolling
restart from `0.13.x` is safe.

An instance before `0.13.0` reads and writes the column. After the migration, its
secret list, its put and its delete fail. Put this limit in the notes of the release
that holds #886:

- Upgrade from `0.13.x` with a rolling restart.
- Before an upgrade from an earlier version, stop each old instance. Then run
  `zelkova migrate`, and start the new instances.

### The removal of the upload code mode (#912)

The session file mode (#887) replaces the upload code mode of `zelkova-browser login`.
Before 1.0, a minor version holds this change. Put these items under "Breaking
changes" in the notes of the release that holds #912:

- `POST /v1/browser-connections/{name}/upload-codes` is gone, and it answers `404`.
  A client creates a session file key with
  `POST /v1/browser-connections/{name}/session-file-keys` in its place.
- `GET /v1/browser-connections/{name}` and `PUT /v1/browser-connections/{name}/session`
  take no `Zelkova-Upload-Code` header. A request with only that header gets `401`.
  `PUT .../session` needs a session of the owner or of a person with
  `zelkova:adapters`.
- `IssuedUploadCode` of `@zelkovajs/core/contracts` is gone.
- `zelkova-browser login` needs `--session-file`, `--public-key`, `--login-url` and
  `--origin`. Without them, it prints the usage and exits with `2`. It asks for no
  upload code. The flag `--identity-proxy` is gone.
- The console has no upload code dialog and no button **Log in with the command
  line**. The page of a connection shows **Log in here** and **Log in on your
  computer**.

The table `browser_upload_codes` stays. The session file keys use it for their
single-use row. A later release can rename it.

Put the limit of a rolling restart in the notes too:

- The console of an older instance still shows the upload code dialog. A new instance
  answers its request with `404`. Use **Log in with a session file** on an older
  instance until each instance runs the new version.

### The ticket of the session file login (#913)

The command `zelkova-browser login` takes one ticket in place of the console values.
Before 1.0, a minor version holds this change. Put these items under "Breaking
changes" in the notes of the release that holds #913, next to the #912 part:

- `zelkova-browser login` takes `--ticket <ticket>` and no connection name. The flags
  `--url`, `--public-key`, `--login-url`, `--origin` and `--channel` are gone. A command
  with one of them prints the usage and exits with `2`.
- `--session-file` is optional, and its path must end in `.json`. The default path is
  in the `Downloads` folder.
- The command starts the installed Google Chrome or Chromium as a normal process, not
  the Chromium of `playwright-core`. Without an installed browser, give
  `--executable-path` or `--cdp-url`.
- The reply of `POST /v1/browser-connections/{name}/session-file-keys` and
  `IssuedSessionFileKey` of `@zelkovajs/core/contracts` add the fields `ticket` and
  `command`.

Put the limit of a rolling restart in the notes too:

- The console of an older instance shows the old command line. The new command
  refuses it. Copy the command from a new instance.

## A later release

Before the merge of the release pull request, add a trusted publisher to each package that a maintainer
published by hand in the last release. Without it, `Stage on npm` fails with `E401`
for that package. After `v0.9.0`, these packages need it:

    for name in @zelkovajs/adapter-browser @zelkovajs/key-gcp-kms \
        @zelkovajs/model-openai @zelkovajs/secrets-op; do
      npm trust github "$name" --repo zelkovajs/zelkova --file release.yml --allow-stage-publish --yes
      sleep 2
    done

Do this only when the release is ready. npm expires a new trusted publisher after
about 48 hours without a publish from the workflow.

`npm trust` asks for a one-time password, also for `npm trust list`. So no script or
workflow can check this step. Run the loop by hand, in an interactive terminal.

1. Do the GitHub steps of the release. The merge creates the tag.
2. Wait for the `Pack` and `Stage on npm` jobs to pass.
3. Open the Staged Packages tab on npmjs.com, or run `npm stage list`.
4. Read each staged version. Then approve it on npmjs.com, or with
   `npm stage approve <stage-id>`. Approve `@zelkovajs/adapter-kit` first and
   `@zelkovajs/core` second. The section "The dependencies between the packages"
   states why.

If one package of a release fails, do not approve the others. Reject each staged
version with `npm stage reject <stage-id>`. Then fix the cause, and release a new
`PATCH` version.

## A dry run

Run the workflow by hand on any branch: `gh workflow run release.yml --ref <branch>`.
The `Pack` job runs all its checks except the check of the tag, and it keeps the
tarballs. The `Stage on npm` job never runs on a branch.

A manual run on a `v*` tag is not a dry run. It stages the packages of that tag.

## When the publish fails

Do not move or delete a pushed tag. Tell the user. A tag is a public record of a
release, and `AGENTS.md` forbids a change to a pushed tag without the user's approval.

### `E401` from `Stage on npm`

The job can fail with this error:

    npm error code E401
    npm error Unable to authenticate, your authentication token seems to be invalid.

Look at the log of the step `Stage each package`. If it shows
`NODE_AUTH_TOKEN: XXXXX-XXXXX-XXXXX-XXXXX`, the OIDC exchange failed. npm then sent
the placeholder token of `setup-node`, and the registry refused it.

The usual cause is a missing, wrong or expired trusted publisher. A trusted
publisher is wrong when it names a different repository or a different workflow file.
If the job fails for each package, look first for a change to one of these names. Do
these steps:

1. Read the "Trusted Publisher" section of the package on npmjs.com. Start with the
   package that the error names.
2. Check the settings: `zelkovajs/zelkova`, `release.yml`, no environment and the
   permission `npm stage publish`.
3. If a trusted publisher is wrong or expired, delete it.
4. Add it again with `npm trust github`. Step 1 of "Set up the trusted publishers"
   states the command.
5. Run `npm stage list`. If it shows a staged version of the release, reject it
   with `npm stage reject <stage-id>`.
6. Run the failed job again with the same tag: `gh run rerun <run-id> --failed`.

The job tries each package, also after an error. So the job can stage the other
packages. Step 5 removes them, so the new run stages all the packages again. The job
summary lists each package as staged, skipped or failed.

The `E401` of `v0.2.1` had this cause. The trusted publishers came after `v0.1.0`. The
`Pack` job of `v0.2.0` failed, so no publish came before the deadline. Attempt 3 of the
run staged all 17 packages, after the maintainer added the trusted publishers again.

The `E401` of `v0.8.0` came from wrong trusted publishers. The repository moved to
`zelkovajs/zelkova`, and commit `b458d25` (#382) changed its URLs. The trusted
publishers on npm still named the old repository. So in attempt 1 of run 47643367531,
the job failed with `E401` for each of the 7 packages on npm. The maintainer changed
the trusted publisher of each package on npmjs.com. Then `gh run rerun 47643367531 --failed` staged all 7 packages.

The `E401` of `v0.9.0` came from two packages with no trusted publisher. A maintainer published
the first version of `@zelkovajs/adapter-kit` and `@zelkovajs/adapter-slack` by hand
at `v0.8.0`. Nobody added their trusted publishers after that release. So in attempt
1 of run 49108007529, the job failed with `E401` for these 2 packages and staged the
other 7. The maintainer added the 2 trusted publishers and rejected the 7 staged
versions. Then `gh run rerun 49108007529 --failed` staged all 9 packages.
