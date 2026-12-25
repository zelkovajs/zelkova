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
own. `docs/agents/releases.md` states its steps.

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

`staging` is the default branch. A ruleset protects both branches after the setup in
`docs/agents/setup.md`. A protected branch takes a change only through a GitHub pull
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
  the skill symlinks and runs `.githooks/tests`. Then it runs `LINT_CMD` and its
  `TEST_CMD`. That command runs only the tests that import a staged file. A staged
  `package.json` or `vitest.config.ts` starts all the tests.
- `pre-push` refuses a bad branch name and an update of a protected branch. If the
  push sends a commit that `origin` does not have, it then runs `CHECK_CMD` and its
  `TEST_CMD`. That command runs all the tests.
- `check-hooks` runs first in each hook. It checks that git can run both hooks.

The related tests follow the imports. They do not include a test that reads a staged
file or starts it as a process. The full suite at the push finds such a failure.

Each hook runs `TEST_CMD` under a lock, `.git/test.lock` in the primary checkout.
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
- Put each test in a suite that a hook runs. The pre-push hook runs `pnpm test`,
  and `pnpm test` runs all the vitest tests. The hooks have no separate slow suite.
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

1. Commit the work on the task branch. The pre-commit hook runs lint and the
   related tests.
2. Review the change. The Code review section above states the steps.
3. Push the task branch to `origin`. The pre-push hook runs the slower checks
   and all the tests.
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

After a merge, `.github/workflows/delete-merged-branch.yml` also deletes the task
branch on `origin`. It never deletes `staging` or `main`. If that workflow deletes the
branch first, `scripts/finish-pr` continues. Keep the GitHub setting "Automatically
delete head branches" off, because that setting can delete `main`.

If the user asks you to keep a branch, do not run `scripts/finish-pr`. Do not run it
for a pull request that another agent or another task owns. The workflow still
deletes the branch on `origin`. To keep it there, restore it on the pull-request page.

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
`Closes #<issue>`, the `Review` part and its test list. If it reports a defect, fix
the defect. Set `PR_BASE` to the base branch of the pull request: `staging`, or `main`
for a hotfix.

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
   related tests.
5. Review the branch again. The Code review section states the steps.
6. Push the branch. The pre-push hook runs the slower checks and all the tests.
7. Wait for the required checks on the new head. Step 5 of the Pull requests section
   states how. Then merge the pull request.

Use a merge, not a rebase. A merge does not rewrite the pushed branch, so it needs no
force push. The squash merge then keeps the merge commit out of `staging`.

Do not use a plain `git merge`. Without `--no-commit`, git makes the commit itself, and
the pre-commit hook does not run.

If you cannot keep both changes, do not choose one of them. Stop, and tell the user
which lines conflict.

## Sub-agents

A parent agent can run sub-agents on independent issues in parallel. Before you start
a sub-agent for an issue, read `docs/agents/sub-agents.md`. If a parent agent gave you
your issue, read the "A sub-agent" section of that file before you start.

A sub-agent does not claim an issue, merge a pull request or abandon an issue. It does
not ask the user. It reports to the parent agent. A reviewer agent is not a sub-agent
in this sense, and it does not need that file.

## Releases

Do not start a release on your own decision. Start one only when the user asks. Before
you start a release or a hotfix, read `docs/agents/releases.md`.

- Merge a release pull request or a hotfix pull request only when the user asks for
  the merge.
- The merge of a release pull request creates the tag and the GitHub release. It then
  stages the packages on npm.
- Do not move or delete a pushed tag without the user's approval.

## Continuous integration

No GitHub workflow checks a pull request, and the ruleset requires no status check.
The git hooks are the only automatic checks before a merge. So do not bypass a hook.
A reviewer agent also reviews each change. The Code review section states the steps.

## Skills

The repository tracks each agent skill in `.agents/skills/`. `.claude/skills/` holds one
symlink for each skill. Before you add or update a skill, read `docs/agents/skills.md`.

| Skill | Source | Version |
| --- | --- | --- |
| `cluedoc` | [KeunwooPark/cluedoc](https://github.com/KeunwooPark/cluedoc) | tag `v1.3.0` |
| `ponytail` | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | tag `v5.4.0` |
| `ponytail-review` | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | tag `v5.4.0` |

Each skill directory holds an exact copy of the upstream files. Do not edit the copy.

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
`CLAUDE.md`. The rules for sub-agents in Claude Code are in
`docs/agents/sub-agents.md`.

Write the path of a file in `docs/agents/` without an `@`. Claude Code loads an `@`
import into each request.

- Enter each task worktree by path.
- The `EnterWorktree` tool and the `isolation: "worktree"` option of the `Agent` tool
  create a worktree in `.claude/worktrees/`. The worktree policy forbids that
  directory. Use `EnterWorktree` only with an explicit `path` under `.worktrees/`. Do
  not set `isolation: "worktree"`.
- The pre-push hook runs the full test suite, and it can take several minutes. A
  commit that changes a core file can also take minutes. Allow for that time. Do not
  time the commit or the push out.
- A commit that returns in seconds possibly did not run the hook. Git skips a missing
  or non-executable hook silently, and exits 0.
- Before you trust a fast commit, check that `.githooks/pre-commit` exists and is
  executable. Check that `git config core.hooksPath` prints `.githooks`.
- If the hook did not run, run its commands by hand.
- The same rules apply to the pre-push hook. A push that returns at once possibly did
  not run it.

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

A repository made from this template needs a setup once. Until it is complete, the
rules above about protected branches and hooks do not hold. The steps are in
`docs/agents/setup.md`. Read that file when the user asks for the setup.

<!-- cluedoc:start -->
## Documentation (Cluedoc)

This repository keeps human-readable, visual "papers" under `.cluedoc/`. The
`features/` tree holds one paper for each feature, and the `terms/` tree holds one
paper for each project term. After a set of code changes, use the **cluedoc** skill.
Update each affected paper: the parent, the paper itself and the children. If you
answer a question about how the system works, read these papers first. Then add a
short Reading Guide to the answer.
<!-- cluedoc:end -->
