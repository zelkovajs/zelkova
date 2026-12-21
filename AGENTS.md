# AGENTS.md

Agent instructions for this repository.

## Writing style

Write in ASD Simplified Technical English (ASD-STE100). Follow these rules.

1. Use one word for one meaning. Use the same term for the same thing everywhere.
2. Keep a procedural sentence to 20 words or fewer. Keep a descriptive sentence to
   25 words or fewer.
3. Give one instruction in each sentence. Use the imperative for an instruction:
   `Run the tests`.
4. Use the active voice. Name who or what does the action.
5. Use the simple tenses only: present, past and future.
6. Do not use an `-ing` word as a noun or as a verb. A technical name is an exception.
7. Keep a paragraph to six sentences or fewer. Keep each paragraph to one topic.
8. Write the warning or the condition before the instruction that it applies to.
9. Keep a technical name as it is. Code identifiers, file paths and command names do
   not change.

This style applies to:

- a chat reply to the user;
- a commit message, a pull-request body, an issue body and an issue comment;
- a code comment and a docstring;
- documentation in this repository.

This style does not apply to:

- a prompt that the product sends to a model. A prompt is product behaviour, and a
  change to one is a product change.
- quoted text, a transcript, code or a log. Quote each one exactly.

Do not rewrite existing text in bulk. Apply the style to text that you write or edit.

Give each sentence a subject and a verb. A heading, a table cell and a list item hold
a phrase. The rules above govern a sentence. Rule 6 exempts a technical name. Find the
name in the code before you claim the exemption.

The pre-commit hook runs `.githooks/lint-prose` on the added lines of each staged
Markdown file. It finds a long sentence and the most common misses of rules 4, 5, 6
and 8. It does not check a chat reply. Before you send a chat reply, read it once
against the rules above.

## Issues

Each task starts from one GitHub issue.

- If the user asks for work that has no issue, create the issue first with
  `gh issue create`. Tell the user the issue number.
- Read the issue and its comments before you start.
- If the issue does not state what "done" means, ask the user before you write code.
- When you create an issue, add a `## Tests` part to its body. The Tests section
  below states its form.
- If an issue has no `## Tests` part, claim it first. The Claim subsection states the
  next steps.
- Do not edit the body of an issue that a different agent claimed.
- Keep the change inside the scope of the issue. If you find other work, open a new
  issue for it. Do not fix it in the current branch.
- Put `Closes #<number>` in the pull-request body. GitHub then closes the issue at
  the merge into `staging`.
- Claim the issue before you create its worktree. The next subsection states how.
- If you abandon an issue, write a comment on it. State what you found and why you
  stopped. Then run `scripts/abandon-issue <number>`.

`scripts/abandon-issue` saves each commit that the base branch does not have under
`refs/abandoned/<issue>/<sha>` on `origin`. It names that ref in a comment on the
issue. Then it removes the worktree, deletes the branch and releases the claim. A
different agent can then claim the issue. The script stops if the worktree has
changes, and then it changes nothing.

GitHub applies `Closes` only to a pull request that targets the default branch. So
`staging` must be the default branch.

A release pull request is the one exception to these rules. It has no issue of its
own. The Releases section below states its steps.

### Claim an issue

All agents use the same GitHub account, so an assignee does not show which agent owns
an issue. A claim ref on `origin` shows it instead: `refs/claims/<number>`. Only one
agent can create it.

Claim the issue, create its branch and create its worktree with one command. Create
a task branch or a task worktree only with this command.

    scripts/claim-issue <number> <type> <slug>

The script prints the absolute path of the new worktree. It stops if the issue has a
claim ref, the `in-progress` label, a branch, a worktree or an open blocker. Then
choose a different issue, and change nothing on it.

After the claim, the script reads the `## Tests` part of the issue. If the issue has
no such part, or the part is empty, the script exits with status 3. You then hold
the claim, and the worktree is ready. Add the test plan to the issue body before you
write code. If you cannot choose the tests, ask the user. Only the owner of the claim
writes the plan, so two agents cannot overwrite each other's plan.

If the user asks you to take an issue that has a claim, tell the user which branch
holds the claim. The script prints that branch. Continue only when the user confirms.
Then ask the user to run `scripts/abandon-issue <number>` for the old claim. After
that, run `scripts/claim-issue`.

If a claim ref has no branch on `origin` and no open pull request, the claim is
possibly stale. Tell the user. Do not delete a claim ref that you did not create.

### Dependencies between issues

An issue depends on a different issue when it needs that issue's change. Record the
dependency with the GitHub "blocked by" relation:

    gh issue edit <number> --add-blocked-by <other-number>

- If you create an issue that needs the change from an open issue, record the
  dependency at once.
- If you find a dependency during the work, record it. Then abandon the issue with
  the steps above, and tell the user.

`scripts/claim-issue` refuses an issue that an open issue blocks.

## Branches

This repository uses two long-lived branches.

| Branch | Holds | Takes changes from |
| --- | --- | --- |
| `staging` | the integrated work for the next release | task branches, through pull requests |
| `main` | the released code | `staging`, through a release pull request |

`staging` is the default branch. A ruleset protects both branches after the setup at
the end of this file. A protected branch takes a change only through a GitHub pull
request. Treat any other branch that a ruleset protects the same way.

- Do not merge a task branch into a protected branch in the local checkout.
- Keep each local protected branch equal to its remote tracking branch.

`scripts/claim-issue` names each task branch `<type>/<issue>-<slug>`, for example
`fix/42-empty-login`. Use one of these types:
`feat`, `fix`, `docs`, `refactor`, `test`, `chore`. A hotfix uses `hotfix`, and its
branch starts from `origin/main`.

The pre-commit hook refuses a commit on `staging` or `main`. The pre-push hook refuses
an update of either branch and a task branch with a different name.

## Worktrees

- Use exactly one worktree and one pull request for each issue that you own.
- Do not put two issues in one worktree. Do not put two issues in one pull request.
- Work on one issue at a time. Merge the current issue's pull request before you
  create the next worktree. A parent agent is the one exception.
- Other agents work on other issues at the same time, each in its own worktree. A
  worktree that another agent owns does not block you.
- `scripts/claim-issue` puts each task worktree at `.worktrees/<issue>-<slug>`. Do not
  create a sibling directory, and do not use a global worktree directory.
- After a merge, run `scripts/finish-pr <number>`. The Pull requests section states
  what it does.
- If you abandon a task, use `scripts/abandon-issue`. The Issues section states the
  steps.

## Git hooks

The repository tracks its hooks in `.githooks/`. Each clone must point git at that
directory once:

    git config core.hooksPath .githooks

If the project has a package manager, put that command in its install step. For
example, use the `prepare` script in `package.json`.

- `pre-commit` refuses a commit on a protected branch. It runs `lint-prose`, checks
  the skill symlinks and runs `.githooks/tests`. Then it runs `LINT_CMD` and
  `TEST_CMD`.
- `pre-push` refuses a bad branch name and an update of a protected branch. If the
  push sends a commit that `origin` does not have, it then runs `CHECK_CMD`.
- `check-hooks` runs first in each hook. It checks that git can run both hooks.

`pre-commit` runs `TEST_CMD` under a lock, `.git/test.lock` in the primary checkout.
All the worktrees of a clone use that one lock. So only one test suite runs at a time.
If a different worktree holds the lock, the hook prints one line and waits. If
the machine has no `flock`, the hook prints a warning and runs the tests without the
lock. macOS does not include `flock`.

If `LINT_CMD`, `TEST_CMD` or `CHECK_CMD` is empty, the hook prints a warning. Tell the
user when you see that warning.

Do not bypass a hook with `--no-verify`. No GitHub check repeats the lint, the tests
or the typecheck.

## Coding

Follow the `ponytail` skill for each coding task. The skill asks for the smallest
change that solves the full task.

- If your agent does not load skills, read `.agents/skills/ponytail/SKILL.md`. Follow
  its rules.
- If `ponytail` conflicts with a rule in this file, the rule in this file wins.
- The Writing style section governs each reply, comment and document. `ponytail` does
  not change it.

## Tests

Each issue holds its test plan in a `## Tests` part of its body. The agent that
writes the issue writes the plan. If the issue has no plan, the owner of the claim
writes it. The agent that does the work follows the plan.

| Level | What it checks | Necessary when |
| --- | --- | --- |
| Unit | one function or module, with no real process, network or database | the change adds or changes logic: a branch, a parser, a calculation |
| Integration | two or more parts across a real boundary: a database, a queue, an API, a file system or a subprocess | the change crosses a boundary, or changes how one part talks to a different part |
| End-to-end (e2e) | a full user flow through the running system | the change alters a flow that a user or a client follows |

Write the plan in this form:

    ## Tests

    - Unit: <what the tests check>
    - Integration: <what the tests check>, or None: <reason>
    - E2E: <what the tests check>, or None: <reason>
    - Regression: <the test that fails before the fix>

- Give each level one line. If a level does not apply, write `None` and the reason.
- Add the Regression line only for a bug fix. Its test fails before the fix and
  passes after it.
- Connect each "done" statement of the issue to at least one test. If no test
  applies, state the reason.
- Use the lowest level that can find the defect. Add a higher level only when a
  lower level cannot find it.
- Put each test in a suite that a hook runs. `TEST_CMD` runs `pnpm test`, and
  `pnpm test` runs all the vitest tests. The hooks have no separate slow suite.
- If the plan changes during the work, edit the `## Tests` part of the issue. State
  the reason in the pull-request body.

## Code review

Review each change before you open its pull request. The author of a change does not
see the wrong assumptions in it. So a fresh reviewer agent reviews the change, not
you.

1. Commit the work on the task branch.
2. Start a new reviewer agent. Do not reuse an agent that saw your work.
3. Give the reviewer only the inputs in the first list below.
4. Wait for the report of the reviewer.
5. Check each finding against the code. A finding is real if its failure scenario can
   occur.
6. Sort each real finding: a defect that the change adds, or a defect that the old
   code had already.
7. Decide the next step. The list after the reviewer instructions states how.

Do not give the reviewer your plan, your reasons or your opinion of the change. That
context makes the review less objective.

Give the reviewer these inputs:

- the issue number;
- the absolute path of the worktree;
- the diff command: `git diff origin/staging...HEAD`. For a hotfix branch, use
  `origin/main` in place of `origin/staging`;
- the instructions in the next list.

Give the reviewer these instructions:

- Run each command in the worktree path.
- Read the issue and its comments with `gh issue view <number> --comments`.
- Read the diff, the code around it and `AGENTS.md`.
- Review with the `ponytail-review` skill. If your agent does not load skills, read
  `.agents/skills/ponytail-review/SKILL.md`. Follow its method and its report format.
- If the skill conflicts with this list, this list wins.
- Look for a bug, a gap between the change and the issue, a broken `AGENTS.md` rule
  and a missing test.
- Compare the tests in the change with the `## Tests` part of the issue. Report each
  planned test that the change does not add. Report a change that needs a higher
  test level than the plan states.
- List each changed behaviour in the diff and the test that covers it. A changed
  behaviour is a new or changed branch, a parser, an API field, a security check or a
  script.
- For a behaviour with no test, write `no test` and report a finding. A pure rename, a
  comment and a doc change need no test.
- For each finding, report the file, the line, the defect and a concrete failure
  scenario.
- Do not report a finding that has no failure scenario.
- If you find no defect, say so. Do not invent a finding.
- Do not edit a file. Do not commit or push.

After each round, decide from the severity and the trend of the findings. A round count
alone does not stop you. Do not stop to ask the user about this decision.

- For each finding that the old code had already and that the issue does not cover,
  open a follow-up issue. Do not fix it in the current branch. A gap between the
  change and the issue counts as a defect that the change adds.
- For each small defect that the change adds, make the fix if the fix is obvious.
  Otherwise, open a follow-up issue for it. An obvious fix needs no new round.
- If the change adds a real defect that is not small, fix it. Commit the fix. Then
  go back to step 2 with a new reviewer agent.
- If no defect that is not small remains, open the pull request. Merge it as the
  Pull requests section states.

If two rounds in a row find new defects that are not small, check the design of the
change before the next round. If the design causes the defects, fix the design.

A sub-agent makes the same decision. It opens the pull request and reports its
decision to the parent agent.

If your tool cannot start a reviewer agent, do not review the change yourself. If you
are a sub-agent, open the pull request. State in your report that the review did not
run. Otherwise, do not open the pull request. Tell the user.

If you change the code after the pull request opens, review the new commits before the
merge. A conflict resolution and a fix for a failed check are two examples. Use the
same steps with a new reviewer agent. Push each fix before the merge. Update the
`Review` part of the pull-request body.

In the pull-request body, add a `Review` part. State the number of rounds and the
reason for your last decision. List each real finding and its fix. Mark each obvious
fix that no reviewer saw. List each follow-up issue. List each finding that you
rejected, and give the reason.

Add a test list to the `Review` part. Start the list with a `Tests:` line. Give one
list item for each changed behaviour: the behaviour and its test file. Copy the final
list from the last reviewer report. If the change alters no behaviour, write
`No behaviour change` in place of the list.

    Tests:

    - <behaviour>: <test file>

## Pull requests

Follow these steps for each issue.

1. Commit the work on the task branch. The pre-commit hook runs lint and the tests.
2. Review the change. The Code review section above states the steps.
3. Push the task branch to `origin`. The pre-push hook runs the slower checks.
4. Open a pull request that targets `staging`.
5. Wait for the required checks: `gh pr checks <number> --watch --required`. If
   the command reports no required checks, continue. No check is then required.
6. When all the required checks pass, squash-merge the pull request on GitHub. If
   the branch conflicts with `staging`, the Conflicts subsection below states the
   steps.
7. Run `scripts/finish-pr <number>`. It refuses a pull request that GitHub has not
   merged. It fast-forwards the local base branch and removes the worktree. Then it
   deletes the branch on `origin` and in the local checkout. It also releases the
   claim and closes the issue.

If the user asks you to keep a branch, do not run `scripts/finish-pr`. Do not run it
for a pull request that another agent or another task owns.

A task pull request comes from a task branch and targets `staging`. Merge it when all
its required checks pass and the last review decision is to merge. You do not need a
request from the user. If the user asks you to hold a pull request, do not merge it.

If a check fails, do not merge. Fix the branch. Review the fix, as the Code review
section states. Push the branch again, and wait for the checks on the new head.

Write the pull-request title in the form `<type>: <summary> (#<issue>)`. In the body,
state what changed, why it changed and how you tested it. Add a `## Review` part, as
the Code review section states.

Before you open the pull request, check the title and the body with
`.githooks/check-pr`. The script checks the branch name, the base branch, the title,
`Closes #<issue>`, the `Review` part and its test list. If it reports a defect, fix the defect. Set
`PR_BASE` to the base branch of the pull request: `staging`, or `main` for a hotfix.

    PR_TITLE="<title>" PR_BODY="$(cat <body-file>)" PR_BASE=<base> \
      PR_HEAD=<branch> sh .githooks/check-pr

### Conflicts between pull requests

Two task pull requests can change the same lines. After the first one merges, the
second one conflicts with `staging`. The agent that owns the second pull request
resolves the conflict. For a sub-agent's pull request, the parent agent resolves it.
The pull request that merged first does not change.

Before you merge, check the merge state:

    gh pr view <number> --json mergeable,mergeStateStatus

If `mergeable` is `UNKNOWN`, GitHub has not computed it yet. Wait a few seconds and
check again. If `mergeable` is `CONFLICTING`, update the branch with these steps:

1. Fetch `origin`.
2. Merge `origin/staging` into the task branch:
   `git merge --no-ff --no-commit origin/staging`.
3. Resolve each conflict. Keep the change from `staging` and the change from your
   branch.
4. Commit the merge with `git commit --no-edit`. The pre-commit hook runs lint and the
   tests.
5. Review the branch again. The Code review section states the steps.
6. Push the branch. The pre-push hook runs the slower checks.
7. Wait for the required checks on the new head. Step 5 of the Pull requests section
   states how. Then merge the pull request.

Use a merge, not a rebase. A merge does not rewrite the pushed branch, so it needs no
force push. The squash merge then keeps the merge commit out of `staging`.

Do not use a plain `git merge`. Without `--no-commit`, git makes the commit itself, and
the pre-commit hook does not run.

If you cannot keep both changes, do not choose one of them. Stop, and tell the user
which lines conflict.

## Sub-agents

A parent agent can run sub-agents on independent issues in parallel. Each sub-agent
works on one issue. The parent agent claims each issue, merges each pull request and
does the cleanup.

The parent agent owns each issue that its sub-agents work on. So the rule "one issue
at a time" does not apply to the parent agent. It applies to each sub-agent.

### The parent agent

1. Choose independent issues. Each issue has no `in-progress` label and no open
   blocker.
2. Do not choose two issues that probably change the same file.
3. Claim each issue with `scripts/claim-issue`. The Claim subsection above states
   how. If the script exits with status 3, add the test plan to the issue before you
   start its sub-agent.
4. Start one sub-agent for each issue. Give it the issue number, the branch and the
   absolute path of the worktree.
5. Run no more than three sub-agents at a time.
6. Wait for each sub-agent to end. Read its report.
7. Merge the pull requests one at a time. Before each merge, check the merge state.
   The Conflicts subsection above states how.
8. After each merge, run `scripts/finish-pr <number>`.

- If a sub-agent reports that the code review did not run, start a reviewer agent
  before the merge. The Code review section states the steps and the decision. Make
  each fix in the worktree of the sub-agent. Push the fix. Add the `Review` part to the
  pull-request body.
- If a pull request conflicts after an earlier merge, resolve the conflict yourself in
  its worktree. The sub-agent has ended, so it cannot resolve it.
- If a sub-agent reports a question for the user, ask the user. Then continue the
  issue yourself, or start a new sub-agent with the answer.
- If a sub-agent fails or stops, read its worktree and its branch. Then continue the
  issue yourself, abandon it, or ask the user.
- If a sub-agent reports a dependency on a different issue, abandon its issue. The
  Issues section states the steps. Tell the user.
- If a sub-agent reports a new issue, tell the user the issue number.
- Before you end, check that no worktree, branch, claim ref or `in-progress` label of
  your issues remains. Leave the ones that the user asked you to keep.
- Before you end, check that no background process of a sub-agent still runs. Stop
  each one that remains. Some tools keep a sub-agent open while it has a live
  background process.

### A sub-agent

- Work only on the issue that the parent agent gives you.
- Work only in the worktree that the parent agent gives you. Do not create a worktree.
- Do not claim an issue. The parent agent claimed it.
- If you find work outside the scope of your issue, open a new issue for it. Do not
  fix it in your branch. Record each dependency, as the Dependencies subsection states.
- If your issue needs the change from a different issue, record the dependency. Commit
  your work on the branch. Then stop. Do not run `scripts/abandon-issue`. Report the
  dependency to the parent agent.
- Commit the change. Then review it.
- Push the branch. Then open the pull request.
- Wait for the required checks.
- If a check fails, fix the branch. Review the fix. Then push the branch again.
- Do not merge the pull request. The parent agent merges it.
- Do not remove the worktree, the branch or the label. The parent agent does the
  cleanup.
- Do not ask the user. If you need a decision from the user, stop. Report the question
  to the parent agent.

A slow command, such as a commit with its hook, can run in the background. These
rules apply to each background process that you start.

- Do not write a loop that waits for a background command. If your tool tells you
  when the command ends, wait for that notice.
- If your tool sends no notice, wait on the process ID of the command.
- Do not use `pgrep -f` to wait for a process. Its pattern also matches the command
  line of the shell that runs it, so the wait does not end.
- Before you send your report, stop each background process that you started.

End with a report to the parent agent. State the pull-request number, the result of
the code review, the result of the required checks, each issue that you created and
each open question.

## Releases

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

### Hotfix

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

## Continuous integration

No GitHub workflow runs on a pull request, and the ruleset requires no status check.
The git hooks are the only automatic checks before a merge. So do not bypass a hook.
A reviewer agent also reviews each change. The Code review section states the steps.

## Skills

The repository tracks each agent skill once, in `.agents/skills/`. Codex, Cline and
other agents read that directory. Claude Code reads only `.claude/skills/`. So
`.claude/skills/` holds one symlink for each skill, for example
`.claude/skills/cluedoc` to `../../.agents/skills/cluedoc`.

| Skill | Source | Version |
| --- | --- | --- |
| `cluedoc` | [KeunwooPark/cluedoc](https://github.com/KeunwooPark/cluedoc) | tag `v1.3.0` |
| `ponytail` | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | tag `v5.4.0` |
| `ponytail-review` | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | tag `v5.4.0` |

The `cluedoc` skill writes feature documentation, the papers, into `.cluedoc/`. The
Coding section and the Code review section state how agents use the `ponytail`
skills.

Each skill directory holds an exact copy of the upstream `SKILL.md`. Do not edit the
copy. The next update removes a local edit. A `ponytail` skill directory also holds
the upstream MIT `LICENSE`. Keep it with the copy. `.githooks/check-skills` checks
that each skill has a correct symlink in `.claude/skills/`.

To add a skill, put it in `.agents/skills/<name>/`. Then create its symlink:
`ln -s ../../.agents/skills/<name> .claude/skills/<name>`. Do not put a copy of a
skill in `.claude/skills/`.

Git on Windows can check out a symlink as a small text file. Then Claude Code does
not find the skill. Before you clone on Windows, turn on Developer Mode or get the
permission to create symlinks. Then turn on `core.symlinks`.

To update a skill, open an issue first. Then run
`scripts/update-skill <cluedoc|ponytail> <tag>`. The script checks that the tag exists,
copies the files from that tag and changes the version in the table above. The name
`ponytail` updates both `ponytail` and `ponytail-review`. Read each new `SKILL.md`
before you commit it, because an agent follows each rule in it.

The `skill-updates` workflow runs `scripts/check-skill-updates` each Monday. You can
also start it by hand. The script compares each tag in the table above with the latest
upstream release. For each new release, it opens one issue. It does not open a second
issue for the same repository and tag, even after someone closes the first issue.

## User documentation

The documentation website holds the documentation for the users of Zelkova. Its
Markdown source is in `docs/site/`, and `docs/site/README.md` states how to add a
page. The `docs` workflow publishes the site from `main` to
<https://zelkovajs.com/>.

- If a pull request changes user-visible behaviour, update the site in that pull
  request. User-visible behaviour includes the API, the configuration, the
  `zelkova` command and the console.
- Write each page in the style of the Writing style section above.
- Import code samples from files that a test or a build checks. Do not copy code
  into a page.

The pre-push hook builds the site. A dead internal link or a missing code file fails
that build.

`docs/decisions/` and `.cluedoc/` are for the contributors. They are not user documentation.

## Claude Code

These rules apply only to Claude Code. Other agents can skip this section.

Claude Code reads `CLAUDE.md` and does not read `AGENTS.md`. So `CLAUDE.md` holds
only the import `@AGENTS.md`. Put each Claude Code rule in this section, not in
`CLAUDE.md`.

- Enter each task worktree by path.
- The `EnterWorktree` tool and the `isolation: "worktree"` option of the `Agent` tool
  create a worktree in `.claude/worktrees/`. The worktree policy forbids that
  directory. Use `EnterWorktree` only with an explicit `path` under `.worktrees/`. Do
  not set `isolation: "worktree"`.
- The pre-commit hook runs lint and the full test suite, and it can take several
  minutes. Allow for that time. Do not time the commit out.
- A commit that returns in seconds possibly did not run the hook. Git skips a missing
  or non-executable hook silently, and exits 0.
- Before you trust a fast commit, check that `.githooks/pre-commit` exists and is
  executable. Check that `git config core.hooksPath` prints `.githooks`.
- If the hook did not run, run its commands by hand.
- The same rules apply to the pre-push hook. A push that returns at once possibly did
  not run it.

### Sub-agents in Claude Code

The Sub-agents section above states the roles. These rules apply to the
`Agent` tool.

- The `isolation: "worktree"` option can start the branch from `main`, not from
  `origin/staging`. It also changes `core.hooksPath` to an absolute path, and it does
  not change the value back. `check-hooks` then fails at the next commit. If you see
  that failure, run `git config core.hooksPath .githooks`.
- Put the worktree path that `scripts/claim-issue` prints in the prompt of the
  sub-agent.
- Tell the sub-agent to run each command in that path. A sub-agent's shell starts in
  the primary checkout, not in the worktree.
- Give the sub-agent the `AGENTS.md` rules for a sub-agent. It does not see your
  conversation.
- Run each sub-agent in the background. The harness tells you when a sub-agent ends.
  Do not poll its output file.
- If the work of a sub-agent goes wrong, stop the sub-agent with `TaskStop`.

### Code review in Claude Code

The Code review section above states the steps. These rules apply to the reviewer
agent.

- Start the reviewer with the `Agent` tool and `subagent_type: "general-purpose"`.
- Do not use `subagent_type: "fork"`. A fork gets your conversation, so its review is
  not objective.
- Do not set `isolation` on the reviewer. The reviewer reads the task worktree.
- Wait for the report of the reviewer before you continue. If the harness runs the
  reviewer in the background, wait for its notice. Do not poll its output file.
- If a sub-agent has no `Agent` tool, it cannot start a reviewer. The Code review
  section states what to do then.

## Setup for a new repository

A repository made from this template needs these steps once. Until they are complete,
the rules above about protected branches and hooks do not hold.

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
5. Set `LINT_CMD` and `TEST_CMD` in `.githooks/pre-commit`.
6. Set `CHECK_CMD` in `.githooks/pre-push`. If the project has integration or e2e
   suites, put them in `CHECK_CMD` too.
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

<!-- cluedoc:start -->
## Documentation (Cluedoc)

This repository keeps human-readable, visual "papers" under `.cluedoc/`. The
`features/` tree holds one paper for each feature, and the `terms/` tree holds one
paper for each project term. After a set of code changes, use the **cluedoc** skill.
Update each affected paper: the parent, the paper itself and the children. If you
answer a question about how the system works, read these papers first. Then add a
short Reading Guide to the answer.
<!-- cluedoc:end -->
