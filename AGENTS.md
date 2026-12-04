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

ASD supplies the full ASD-STE100 dictionary on request, and you cannot check every
word against it. Apply the rules above. Apply the principle of the dictionary as well:
one word for one meaning, and the simplest common word.

### Check your own text before you send it

The rules above are complete. A miss happens because nobody checks, not because a
rule is absent. So read your own draft once against this list before you send it.
Check a chat reply as well. You write more chat replies than any other text.

These four patterns carry most of the misses. Each one has a repair.

| Look for | Rule | Repair |
| --- | --- | --- |
| `is`, `was`, `are` or `were` beside a past participle: "is needed", "was built" | 4 | Name the actor: "the build needs no change" |
| `is` or `are` beside an `-ing` word: "you are seeing", "stops being sent" | 5 | Use the simple present: "you see" |
| an `-ing` word after a preposition: "before answering", "worth naming" | 6 | Use a clause: "before I answered" |
| a condition after the instruction that it applies to: "do X, on the condition that Y" | 8 | Put the condition first: "If Y, do X." |

Two more checks need a count, not a pattern.

- Count the words in your longest sentence. A procedural sentence takes 20 words and
  a descriptive sentence takes 25.
- Give each sentence a subject and a verb. A fragment is not shorter English. It is
  incomplete English.

A heading, a table cell and a list item hold a phrase. The rules above govern a
sentence.

Rule 6 exempts a technical name. Find the name in the code before you claim the
exemption.

## Issues

Each task starts from one GitHub issue.

- If the user asks for work that has no issue, create the issue first with
  `gh issue create`. Tell the user the issue number.
- Read the issue and its comments before you start.
- If the issue does not state what "done" means, ask the user before you write code.
- Own one issue at a time. The Worktrees section below states the limits. A parent
  agent is the one exception. The Sub-agents section below states its limits.
- Keep the change inside the scope of the issue. If you find other work, open a new
  issue for it. Do not fix it in the current branch.
- Put `Closes #<number>` in the pull-request body. GitHub then closes the issue at
  the merge into `staging`.
- Claim the issue before you create its worktree. The next subsection states how.
- If you abandon an issue, write a comment on it. State what you found and why you
  stopped. Then release the claim. The next subsection states how.

GitHub applies `Closes` only to a pull request that targets the default branch. So
`staging` must be the default branch. If the issue stays open after the merge, close
it with `gh issue close <number>`.

A release pull request is the one exception to these rules. It has no issue of its
own. The Releases section below states its steps.

### Claim an issue

All agents use the same GitHub account, so an assignee does not show which agent owns
an issue. A claim ref on `origin` shows it instead: `refs/claims/<number>`. Each issue
has one claim ref, and only one agent can create it.

Before you claim an issue, check that nobody owns it:

    gh issue view <number> --json labels
    git ls-remote origin "refs/claims/<number>"
    git ls-remote --heads origin "*/<number>-*"
    git worktree list

If the claim ref or the `in-progress` label exists, choose a different issue. If a
branch or a worktree for the issue exists, choose a different issue. If an open issue
blocks it, choose a different issue. The next subsection states how to check.

If nobody owns the issue, create the claim ref:

    git fetch origin
    claim=$(git commit-tree "origin/staging^{tree}" -p origin/staging \
      -m "Claim #<number>. Branch: <branch>.")
    git push origin --force-with-lease=refs/claims/<number>: \
      "$claim:refs/claims/<number>"

The empty value after `refs/claims/<number>:` tells GitHub to create the ref only if
it does not exist. Two agents can push at the same moment, and GitHub accepts only one
push. Each agent pushes its own commit, so the second push cannot match the first.

If the push fails, a different agent owns the issue. Choose a different issue. Change
nothing on the issue, because the claim belongs to the other agent.

If the push succeeds, you own the issue. Then do these steps:

1. Add the label: `gh issue edit <number> --add-label in-progress`.
2. Write a comment: `gh issue comment <number> --body "Claimed. Branch: <branch>."`
3. Create the worktree, and push the new branch to `origin`.

The label and the comment show the claim in the GitHub UI. The claim ref is the lock.

This command shows which branch holds a claim:

    git fetch origin "refs/claims/<number>" && git log -1 --format=%s FETCH_HEAD

If the user asks you to take an issue that has a claim, tell the user which branch
holds the claim. Continue only when the user confirms.

If a claim ref has no branch on `origin` and no open pull request, the claim is
possibly stale. Tell the user. Do not delete a claim ref that you did not create.

After the merge, or when you abandon the issue, release the claim:

    git push origin --delete "refs/claims/<number>"
    gh issue edit <number> --remove-label in-progress

### Dependencies between issues

An issue depends on a different issue when it needs that issue's change. Record the
dependency with the GitHub "blocked by" relation:

    gh issue edit <number> --add-blocked-by <other-number>

- If you create an issue that needs the change from an open issue, record the
  dependency at once.
- If you find a dependency during the work, record it. Then abandon the issue with
  the steps above, and tell the user.
- Do not start an issue while an issue that blocks it is still open. Choose a
  different issue.
- After a blocking issue closes, fetch `origin` before you create the worktree. The
  new branch then holds the change from the blocking issue.

This command prints the open issues that block an issue. An empty list means that
nothing blocks it:

    gh issue view <number> --json blockedBy \
      --jq '[.blockedBy.nodes[] | select(.state == "OPEN") | .number]'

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
- Do not commit a task change onto a protected branch.
- Keep each local protected branch equal to its remote tracking branch.

Create each task branch from `origin/staging`. Name the branch
`<type>/<issue>-<slug>`, for example `fix/42-empty-login`. Use one of these types:
`feat`, `fix`, `docs`, `refactor`, `test`, `chore`.

A hotfix branch is the one exception. It starts from `origin/main` and uses the type
`hotfix`. The Hotfix section below states its steps.

## Worktrees

- Use exactly one worktree and one pull request for each issue that you own.
- Do not put two issues in one worktree. Do not put two issues in one pull request.
- Work on one issue at a time. Merge the current issue's pull request before you
  create the next worktree. A parent agent is the one exception.
- Other agents work on other issues at the same time, each in its own worktree. A
  worktree that another agent owns does not block you.
- Create a task worktree inside this repository at `.worktrees/<task>`. Do not create
  a sibling directory, and do not use a global worktree directory.
- Keep `.worktrees/` in `.gitignore`. A nested worktree then does not appear in
  repository status.
- After you merge or abandon a task, check that its worktree is clean. Remove the
  worktree with `git worktree remove`. Prune the stale worktree metadata.
- Remove the worktree before you delete its branch. A worktree holds its branch
  checked out, and git refuses to delete such a branch.
- Delete the task branch after the merge. The Branch cleanup section below states the
  steps.

These commands create a worktree for issue 42:

    git fetch origin
    git worktree add -b fix/42-empty-login .worktrees/42-empty-login origin/staging

## Git hooks

The repository tracks its hooks in `.githooks/`. Each clone must point git at that
directory once:

    git config core.hooksPath .githooks

If the project has a package manager, put that command in its install step. For
example, use the `prepare` script in `package.json`.

- `pre-commit` runs lint and the tests. It reads `LINT_CMD` and `TEST_CMD`.
- `pre-push` runs the slower checks, such as the build and the typecheck. It reads
  `CHECK_CMD`.
- `check-hooks` runs first in each hook. It checks that git can run both hooks.

Each hook file sets its own commands. If a command is empty, the hook prints a
warning and checks nothing. Tell the user when you see that warning.

Git skips a missing or non-executable hook silently and exits 0. So a hook cannot
report its own absence. `check-hooks` checks each hook in the index instead.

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
6. Fix each real finding. Commit the fix.
7. If you changed the code in step 6, go back to step 2 with a new reviewer agent.

Do not give the reviewer your plan, your reasons or your opinion of the change. That
context makes the review less objective.

Stop after three rounds. If a real finding remains, do not open or merge the pull
request. If the fix from the third round has no review, do not open or merge the pull
request. Tell the user. If you are a sub-agent, tell the parent agent.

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
- For each finding, report the file, the line, the defect and a concrete failure
  scenario.
- Do not report a finding that has no failure scenario.
- If you find no defect, say so. Do not invent a finding.
- Do not edit a file. Do not commit or push.

If your tool cannot start a reviewer agent, do not review the change yourself. If you
are a sub-agent, open the pull request. State in your report that the review did not
run. Otherwise, do not open the pull request. Tell the user.

If you change the code after the pull request opens, review the new commits before the
merge. A conflict resolution and a fix for a failed check are two examples. Use the
same steps with a new reviewer agent. Push each fix before the merge. Update the
`Review` part of the pull-request body.

In the pull-request body, add a `Review` part. State the number of rounds. List each
real finding and its fix. List each finding that you rejected, and give the reason.

## Pull requests

Follow these steps for each issue.

1. Commit the work on the task branch. The pre-commit hook runs lint and the tests.
2. Review the change. The Code review section above states the steps.
3. Push the task branch to `origin`. The pre-push hook runs the slower checks.
4. Open a pull request that targets `staging`.
5. If the pull request has checks, wait for them:
   `gh pr checks <number> --watch --required`.
6. When all the required checks pass, squash-merge the pull request on GitHub. If
   the branch conflicts with `staging`, the Conflicts subsection below states the
   steps.
7. Fetch `origin`. Fast-forward the local `staging` from `origin/staging` with
   `git pull --ff-only`.
8. Remove the task worktree. The Worktrees section above states how.
9. Delete the task branch on `origin` and in the local checkout. The next section
   states the steps.
10. Release the claim: delete the claim ref, and remove the `in-progress` label. The
    Claim subsection above states the commands.

Merge a task pull request when all its required checks pass and its code review
leaves no real finding. You do not need a request from the user. If the user asks you
to hold a pull request, do not merge it. If you are a sub-agent, do not merge. The
parent agent merges each pull request.

This rule applies only to a task pull request that targets `staging`. A release pull
request and the two hotfix pull requests are not task pull requests. Merge each one
only when the user asks for the merge.

If a check fails, do not merge. Fix the branch. Review the fix, as the Code review
section states. Push the branch again, and wait for the checks on the new head.

Write the pull-request title in the form `<type>: <summary> (#<issue>)`. In the body,
state what changed, why it changed and how you tested it. Add the `Review` part that
the Code review section states. A release pull request uses the title
`Release vX.Y.Z` instead.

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

## Branch cleanup after a merge

A merged task branch holds no work that the protected branch lacks. Delete the branch
on `origin`, and delete it in the local checkout. The repository then keeps one branch
for each open task.

A squash merge does not put the branch's own commits into `staging`. `git branch -d`
reads that history and refuses the deletion. So confirm the merge first, and then
force the local deletion.

    gh pr view <number> --json state,mergedAt
    git push origin --delete <branch>
    git branch -D <branch>
    git fetch --prune

If the state is not `MERGED`, keep the branch. Tell the user what you found.

If the user asks you to keep a branch, keep it. This section covers the task branch
that you own. Do not delete a branch that another agent or another task owns.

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
3. Claim each issue, and create its worktree under `.worktrees/`. The Claim
   subsection above states how.
4. Start one sub-agent for each issue. Give it the issue number, the branch and the
   absolute path of the worktree.
5. Run no more than three sub-agents at a time.
6. Wait for each sub-agent to end. Read its report.
7. Merge the pull requests one at a time. Before each merge, check the merge state.
   The Conflicts subsection above states how.
8. After each merge, do steps 7 to 10 of the Pull requests section.

- If a sub-agent reports that the code review did not run, start a reviewer agent
  before the merge. The Code review section states the steps. Fix each real finding
  in the worktree of the sub-agent. Push the fix. Add the `Review` part to the
  pull-request body.
- If a pull request conflicts after an earlier merge, resolve the conflict yourself in
  its worktree. The sub-agent has ended, so it cannot resolve it.
- If a sub-agent reports a question for the user, ask the user. Then continue the
  issue yourself, or start a new sub-agent with the answer.
- If a sub-agent fails or stops, read its worktree and its branch. Then continue the
  issue yourself, abandon it, or ask the user.
- Before you end, check that no worktree, branch, claim ref or `in-progress` label of
  your issues remains. Leave the ones that the user asked you to keep.
- Before you end, check that no background process of a sub-agent still runs. Stop
  each one that remains. Some tools keep a sub-agent open while it has a live
  background process.

### A sub-agent

- Work only on the issue that the parent agent gives you.
- Work only in the worktree that the parent agent gives you. Do not create a worktree.
- Do not claim an issue. The parent agent claimed it.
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
the code review, the result of the required checks, and each open question.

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

1. Create the task branch from `origin/main`. Name it `hotfix/<issue>-<slug>`.
2. Commit the fix. Then review it. The Code review section states the steps.
3. Open a pull request that targets `main`.
4. When the user asks for the merge, squash-merge it. Then tag a `PATCH` release.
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

The repository tracks its agent skills in two directories. Claude Code reads
`.claude/skills/`. Codex, Cline and other agents read `.agents/skills/`.

| Skill | Source | Version | Directories |
| --- | --- | --- | --- |
| `cluedoc` | [KeunwooPark/cluedoc](https://github.com/KeunwooPark/cluedoc) | tag `v1.1.0` | `.claude/skills/` |
| `ponytail` | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | tag `v5.3.3` | both |
| `ponytail-review` | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | tag `v5.3.3` | both |

The `cluedoc` skill writes feature documentation, the papers, into `.cluedoc/`. The
Coding section and the Code review section state how agents use the `ponytail`
skills.

Each skill directory holds an exact copy of the upstream `SKILL.md`. Do not edit the
copy. A local edit is lost at the next update. A `ponytail` skill directory also holds
the upstream MIT `LICENSE`. Keep it with the copy.

To update `cluedoc`, open an issue first. Then copy the file from the new tag:

    gh api "repos/KeunwooPark/cluedoc/contents/SKILL.md?ref=<tag>" --jq .content \
      | base64 -d > .claude/skills/cluedoc/SKILL.md

To update the `ponytail` skills, open an issue first. Check that the new tag exists.
A wrong tag empties each file that the loop below writes.

    gh api "repos/DietrichGebert/ponytail/git/ref/tags/<tag>" --jq .ref

Then copy the files from the new tag into both directories:

    for dir in .claude/skills .agents/skills; do
      for s in ponytail ponytail-review; do
        mkdir -p "$dir/$s"
        gh api "repos/DietrichGebert/ponytail/contents/skills/$s/SKILL.md?ref=<tag>" \
          --jq .content | base64 -d > "$dir/$s/SKILL.md"
        gh api "repos/DietrichGebert/ponytail/contents/LICENSE?ref=<tag>" \
          --jq .content | base64 -d > "$dir/$s/LICENSE"
      done
    done

Read the new `SKILL.md` files before you commit them. An agent follows each rule in
them.

Change the version in the table above in the same commit.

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

`SPECS.md`, `WHITEPAPER.md`, `docs/decisions/` and `.cluedoc/` are for the
contributors. They are not user documentation.

## Claude Code

These rules apply only to Claude Code. Claude Code reads `CLAUDE.md`, and that file
imports this file.

- Create a task worktree with `git worktree add .worktrees/<task>`. Enter it by path.
- The `EnterWorktree` tool defaults to `.claude/worktrees/`, and the worktree policy
  forbids that directory. Use the tool only with an explicit `path` argument that
  points at a worktree under `.worktrees/`.
- The pre-commit hook runs lint and the full test suite, and it can take several
  minutes. Allow for that time. Do not time the commit out.
- A commit that returns in seconds possibly did not run the hook. Git skips a missing
  or non-executable hook silently, and exits 0.
- Before you trust a fast commit, check that `.githooks/pre-commit` exists and is
  executable. Check that `git config core.hooksPath` prints `.githooks`.
- If the hook did not run, run its commands by hand.
- The same rules apply to the pre-push hook. A push that returns at once possibly did
  not run it.

### The Agent tool

The Sub-agents section above states the roles. These rules apply to the `Agent`
tool.

- Do not set `isolation: "worktree"` on the `Agent` tool. It creates the worktree in
  `.claude/worktrees/`, and it can start the branch from `main`, not from
  `origin/staging`.
- That option also changes `core.hooksPath` to an absolute path, and it does not
  change the value back. `check-hooks` then fails at the next commit. If you see that
  failure, run `git config core.hooksPath .githooks`.
- Create each worktree yourself with `git worktree add`, as the Worktrees section
  states. Put its absolute path in the prompt of the sub-agent.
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
3. Add a ruleset for `staging` and `main`. The list below states its settings.
4. Set `LINT_CMD` and `TEST_CMD` in `.githooks/pre-commit`.
5. Set `CHECK_CMD` in `.githooks/pre-push`.
6. Put `git config core.hooksPath .githooks` in the project's install step.
7. Run `/cluedoc init` after the project has its first code. The command writes the
   first papers to `.cluedoc/`. It also adds a sync block to `AGENTS.md`.
8. If the `in-progress` label does not exist, create it:
   `gh label create in-progress --color FBCA04`.

The template itself holds no `.cluedoc/` papers. Papers about the template would be
wrong for each new repository.

Each clone also needs `git config core.hooksPath .githooks` once, unless the install
step runs it.

Give the ruleset these settings:

- Require a pull request before a merge.
- If the project adds a CI workflow, require its job as a status check.
- Allow the squash method and the merge-commit method.
- Do not require an up-to-date branch. After each release, `main` holds a merge
  commit that `staging` lacks.

<!-- cluedoc:start -->
## Documentation (Cluedoc)

This repository keeps human-readable, visual "papers" under `.cluedoc/`, one per feature. After finishing a set of code changes, use the **cluedoc** skill to update every affected paper — parent, self, and children — so the docs stay in sync with the code. When answering questions about how the system works, consult these papers and append a short Reading Guide.
<!-- cluedoc:end -->
