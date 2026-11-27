@AGENTS.md

<!--
This file exists so that Claude Code loads AGENTS.md. Claude Code reads CLAUDE.md
and does not read AGENTS.md. Without the import above, none of the agent
instructions reach Claude Code. Keep the rules themselves in AGENTS.md, because
every other agent reads that file.

Add Claude-specific instructions below the import, not in AGENTS.md.
-->

## Claude Code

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

### Replies to Hawky

The auto mode classifier refuses a `gh api` call that posts `@hawky ignore`. So
`.claude/settings.json` allows one script for that reply, and no other `gh api` call.

- Use only `scripts/hawky-reply.sh <pr> <comment-id> <body-file>` to reply to a Hawky
  finding.
- Run the script from the root of the checkout or the worktree. The allow rule
  matches only the relative path `scripts/hawky-reply.sh`.
- Start the body with `@hawky ignore`. Then give the evidence: the commit, the lines
  and the command output that show why the finding is wrong.
- Give the ID of the first comment of the thread, not the ID of a reply.

The script refuses a comment that Hawky did not write. It also refuses a body that
has no evidence. This evidence is the check that remains, because no person reads the
reply before Hawky acts on it.

### Sub-agents

The Sub-agents section of `AGENTS.md` states the roles. These rules apply to the
`Agent` tool.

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
