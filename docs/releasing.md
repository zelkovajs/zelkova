# Releasing to npm

This page states how a release of Zelkova goes to the public npm registry. The
Releases section of `AGENTS.md` states the steps on GitHub: the release pull request,
the merge commit, the tag and the GitHub release.

The workflow `.github/workflows/release.yml` runs when a `v*` tag arrives. It has two
jobs:

| Job | What it does | When it runs |
| --- | --- | --- |
| `Pack` | Checks that the tag commit is on `main` and that each package has the version of the tag. Then it builds, typechecks, lints, tests and packs the 6 packages. It keeps the tarballs as the artifact `npm-tarballs` for 30 days. | At each `v*` tag, and at each manual run |
| `Stage on npm` | Stages each tarball on npm with trusted publishing (OIDC). It stores no npm token. | At a `v*` tag, if the repository variable `NPM_TRUSTED_PUBLISHING` is `true` |

A staged version is not public. A maintainer approves it on npmjs.com with 2FA, and
then npm publishes it. The workflow cannot publish a package without that approval.

The repository is private, so npm makes no provenance for the packages. If the
repository becomes public, npm makes provenance for each trusted publish.

## What you need

- An npm account with 2FA, and write access to the npm organization `zelkovajs`.
- npm 11.15.0 or later on your computer: `npm install -g npm@latest`.
- The GitHub CLI, `gh`, signed in to `KontextMachine`.

## The first publish of a new package

npm sets up a trusted publisher only for a package that already exists. So a
maintainer publishes the first version of each new package from a computer. The
first release, `v0.1.0`, needs these steps for all 16 packages.

1. Do the GitHub steps of the release up to the tag push. Keep `NPM_TRUSTED_PUBLISHING`
   unset, so the `Stage on npm` job does not run.
2. Wait for the `Pack` job of the tag to pass.
3. Download its tarballs into an empty folder:

       gh run download <run-id> --repo KontextMachine/zelkova --name npm-tarballs --dir tarballs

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
release stages all the packages as normal.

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

`@zelkovajs/adapter-gdrive` (issue #232) is new after `v0.4.0`. It uses API of
`@zelkovajs/core/contracts` that `0.4.0` does not have, such as `StorageAdapter`. So
the steps above cannot publish it before the next release. The `Stage on npm` job of
that release cannot stage it either, because npm does not have it. Decide the order
of its first publish before the next tag push.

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

So add the trusted publishers only when a release is ready. Before the deadline, push
the tag of a release, or run the failed `Stage on npm` job again.

1. Add a trusted publisher to each package. The loop reads the name of each package
   from its tarball, so it includes `create-zelkova`. Each call can stage only, not
   publish:

       for t in ./tarballs/*.tgz; do
         name=$(tar -xzOf "$t" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0)).name')
         npm trust github "$name" --repo KontextMachine/zelkova --file release.yml --allow-stage-publish --yes
         sleep 2
       done

   npm asks for 2FA at the first call. The next calls in the same 5 minutes need no
   2FA.
2. Check one package: `npm trust list @zelkovajs/core`.

   You can also check the status on npmjs.com. Open
   `https://www.npmjs.com/package/<name>/access`, and read the "Trusted Publisher"
   section. It shows `KontextMachine/zelkova`, `release.yml`, the permission
   `npm stage publish` and the status. After the first stage from the workflow, the
   status is no longer "Pending validation".
3. Set the repository variable:

       gh variable set NPM_TRUSTED_PUBLISHING --repo KontextMachine/zelkova --body true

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

## Before the release pull request

The root `README.md` and the documentation website must describe the code of the
release. A note about a version or about `staging` can become wrong at the release.

1. Search the user documentation for such a note:

       grep -rnE 'staging|[0-9]+\.[0-9]+\.[0-9]+' README.md docs/site --include='*.md'

2. If a note becomes wrong at the release, change it on a task branch. Merge that
   branch into `staging` before the release pull request.

## The release notes

The body of the release pull request and the GitHub release hold the release notes.
The Releases section of `AGENTS.md` states the four groups: breaking changes, added,
changed and fixed.

SPECS.md, section "Compatibility of the public interfaces", states the rule for a
breaking change to the `/v1` API, to `@zelkovajs/core/contracts` and to the identity
contract of a console. Before 1.0, a minor version can hold such a change, and the
release notes name each one. From 1.0, no breaking change comes inside one major
version.

So before 1.0, start the notes with a group "Breaking changes" if the release holds
one. In that group, write one item for each change:

- the endpoint, page path, field, query value, error code or exported name that
  changed;
- what a client must change;
- the pull request of the change.

To find each change, read the diff since the last tag. The server holds `/v1`.
Identity holds `/auth` and the page paths of the identity contract.
`packages/core/src/exports/contracts.ts` states the modules of
`@zelkovajs/core/contracts`:

    git diff <last-tag>..origin/staging -- packages/core/src/server \
      packages/core/src/identity \
      packages/core/src/exports/contracts.ts packages/core/src/contracts \
      packages/core/src/data packages/core/src/llm

If the release holds no breaking change, leave out the group. A patch release never
holds one.

## A later release

1. Do the GitHub steps of the release, with the tag push.
2. Wait for the `Pack` and `Stage on npm` jobs to pass.
3. Open the Staged Packages tab on npmjs.com, or run `npm stage list`.
4. Read each staged version. Then approve it on npmjs.com, or with
   `npm stage approve <stage-id>`.

If one package of a release fails, do not approve the others. Reject each staged
version with `npm stage reject <stage-id>`. Then fix the cause, and release a new
`PATCH` version.

## A dry run

Run the workflow by hand on any branch: `gh workflow run release.yml --ref <branch>`.
The `Pack` job runs all its checks except the check of the tag, and it keeps the
tarballs. The `Stage on npm` job never runs without a tag.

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

The usual cause is a trusted publisher that is missing, wrong or expired. Do these
steps:

1. Read the "Trusted Publisher" section of the package on npmjs.com. Start with the
   package that the error names.
2. Check the settings: `KontextMachine/zelkova`, `release.yml`, no environment and the
   permission `npm stage publish`.
3. If a trusted publisher is wrong or expired, delete it.
4. Add it again with `npm trust github`. Step 1 of "Set up the trusted publishers"
   states the command.
5. Run `npm stage list`. If it shows a staged version of the release, reject it
   with `npm stage reject <stage-id>`.
6. Run the failed job again with the same tag: `gh run rerun <run-id> --failed`.

The loop of the job stops at the first error. The packages before that error are
already staged. Step 5 removes them, so the new run stages all the packages again.

The `E401` of `v0.2.1` had this cause. The trusted publishers came after `v0.1.0`. The
`Pack` job of `v0.2.0` failed, so no publish came before the deadline. Attempt 3 of the
run staged all 17 packages, after the maintainer added the trusted publishers again.
