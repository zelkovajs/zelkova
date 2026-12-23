# Releases

Read `AGENTS.md` first. A section that this file names and does not hold is in
`AGENTS.md`.

A release moves the work on `staging` to `main` and gives it a version.

Use semantic versions: `vMAJOR.MINOR.PATCH`.

- Increase `MAJOR` for a change that breaks a public interface.
- Increase `MINOR` for a new feature that keeps compatibility.
- Increase `PATCH` for a fix only.

Do not start a release on your own decision. Start one only when the user asks.

Follow these steps for each release.

1. Fetch `origin`. Read the changes since the last tag:
   `git log --oneline <last-tag>..origin/staging`. If no tag exists, use
   `git log --oneline origin/main..origin/staging`.
2. Propose the next version to the user. State the reason for the increase.
3. If the project stores the version in a file, change it on a task branch. Merge
   that branch into `staging` with the normal pull-request steps.
4. Open a pull request from `staging` to `main`. Use the title `Release vX.Y.Z`.
5. In the body, list the changes in four groups: breaking changes, added, changed and
   fixed. `docs/releasing.md` states the group of breaking changes.
6. Wait for the required checks. Step 5 of the Pull requests section states how.
7. When the user asks for the merge, merge with a merge commit. Do not squash.
8. Fetch `origin`. Fast-forward the local `main` with `git pull --ff-only`.
9. Tag the merge commit and push the tag.
10. Create the GitHub release from the tag.

A merge commit keeps the `staging` commits in `main`. A squash merge makes `main`
and `staging` diverge, and the next release pull request then shows old changes.

These commands do steps 9 and 10. The first command prints the SHA of the merge
commit. Tag that SHA, not `origin/main`, because `origin/main` can move after the
merge.

    gh pr view <number> --json mergeCommit --jq .mergeCommit.oid
    git tag -a vX.Y.Z <sha> -m "Release vX.Y.Z"
    git push origin vX.Y.Z
    gh release create vX.Y.Z --title "vX.Y.Z" --notes-file <notes-file>

A workflow on `main` or on a `v*` tag can deploy or publish the release. If a deploy
fails, tell the user. Do not move or delete a pushed tag without the user's approval.

The tag push starts `.github/workflows/release.yml`. That workflow packs the packages
and stages them on npm. `docs/releasing.md` states the steps after the tag push.

- Do not approve a staged version on npm. Only the user approves it, with 2FA.
- If the `Pack` job or the `Stage on npm` job fails, tell the user. Do not publish
  from your own computer.

## Hotfix

A hotfix repairs `main` before the next normal release.

1. Run `scripts/claim-issue <issue> hotfix <slug>`. The branch starts from `origin/main`.
2. Commit the fix. Then review it. The Code review section states the steps.
3. Open a pull request that targets `main`.
4. When the user asks for the merge, squash-merge it. Then tag a `PATCH` release.
   Then run `scripts/finish-pr <number>`.
5. Open a second pull request from `main` to `staging`. Use the title
   `Merge hotfix vX.Y.Z into staging`.
6. When the user asks for the merge, merge it with a merge commit. Do not squash.

Step 6 puts the hotfix commit itself into `staging`. A squash there makes `main` and
`staging` diverge.
