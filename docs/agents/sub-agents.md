# Sub-agents

Read `AGENTS.md` first. A section that this file names and does not hold is in
`AGENTS.md`.

A parent agent can run sub-agents on independent issues in parallel. Each sub-agent
works on one issue. The parent agent claims each issue, merges each pull request and
does the cleanup.

The parent agent owns each issue that its sub-agents work on. So the rule "one issue
at a time" does not apply to the parent agent. It applies to each sub-agent.

## The parent agent

1. Choose independent issues. Each issue has no `in-progress` label and no open
   blocker.
2. Do not choose two issues that probably change the same file.
3. Claim each issue with `scripts/claim-issue`. The Claim subsection of `AGENTS.md`
   states how. If the script exits with status 3, add the test plan to the issue
   before you start its sub-agent.
4. Start one sub-agent for each issue. Give it the issue number, the branch and the
   absolute path of the worktree.
5. Run no more than three sub-agents at a time.
6. Wait for each sub-agent to end. Read its report.
7. Merge the pull requests one at a time. Before each merge, check the merge state.
   The Conflicts subsection of `AGENTS.md` states how.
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

## A sub-agent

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

## Sub-agents in Claude Code

These rules apply only to Claude Code. They govern the `Agent` tool.

- The `isolation: "worktree"` option can start the branch from `main`, not from
  `origin/staging`. It also changes `core.hooksPath` to an absolute path, and it does
  not change the value back. `check-hooks` then fails at the next commit. If you see
  that failure, run `git config core.hooksPath .githooks`.
- Put the worktree path that `scripts/claim-issue` prints in the prompt of the
  sub-agent.
- Tell the sub-agent to run each command in that path. A sub-agent's shell starts in
  the primary checkout, not in the worktree.
- Give the sub-agent the rules in the "A sub-agent" section above. It does not see
  your conversation.
- Run each sub-agent in the background. The harness tells you when a sub-agent ends.
  Do not poll its output file.
- If the work of a sub-agent goes wrong, stop the sub-agent with `TaskStop`.
