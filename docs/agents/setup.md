# Setup for a new repository

Read `AGENTS.md` first. A section that this file names and does not hold is in
`AGENTS.md`.

A repository made from this template needs these steps once. Until they are complete,
the rules in `AGENTS.md` about protected branches and hooks do not hold.

The template's default branch is `staging`, and GitHub copies only that branch by
default. Do not select "Include all branches" when you create the repository. Step 1
then gives `main` and `staging` one common history.

1. If `main` does not exist, create it from `staging`. Push it to `origin`.
2. If `staging` is not the default branch, run
   `gh repo edit --default-branch staging`.
3. Add a ruleset for `staging` and `main`. The list below states its settings. Then
   check that GitHub applies it. The text after the list states how.
4. If the `in-progress` label does not exist, create it:
   `gh label create in-progress --color FBCA04`. `scripts/claim-issue` needs it.
5. Set `LINT_CMD` and `TEST_CMD` in `.githooks/pre-commit`. This `TEST_CMD` gets the
   path of each staged file as an argument.
6. Set `CHECK_CMD` and `TEST_CMD` in `.githooks/pre-push`. This `TEST_CMD` runs all
   the tests. If the project has integration or e2e suites, put them in `CHECK_CMD`.
7. Put `git config core.hooksPath .githooks` in the project's install step.
8. Run `/cluedoc init` after the project has its first code. The command writes the
   first papers to `.cluedoc/`. It also adds a sync block to `AGENTS.md`.
9. Replace `README.md` with a README for the new project.
10. Delete `docs/performance-card.md`. The card measures the template, not the new
    project.

The template itself holds no `.cluedoc/` papers. Papers about the template would be
wrong for each new repository. The template's `README.md` describes the template, so
it is wrong for each new repository too.

If the install step does not run `git config core.hooksPath .githooks`, run it once in
each clone.

Give the ruleset these settings:

- Require a pull request before a merge.
- If the project adds a CI workflow, require its job as a status check.
- Allow the squash method and the merge-commit method.
- Do not require an up-to-date branch. After each release, `main` holds a merge
  commit that `staging` lacks.

GitHub applies a ruleset to a private repository only on a paid plan. On a free plan,
the ruleset has no effect, and nothing protects `staging` and `main`. After step 3,
check the rules that GitHub applies to each branch:

    gh api "repos/{owner}/{repo}/rules/branches/staging" --jq '[.[].type]'
    gh api "repos/{owner}/{repo}/rules/branches/main" --jq '[.[].type]'

If a command fails or prints `[]`, the ruleset has no effect. Stop, and tell the user.
The user can make the repository public or move to a paid plan.
