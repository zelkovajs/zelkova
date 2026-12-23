# Skills

Read `AGENTS.md` first. A section that this file names and does not hold is in
`AGENTS.md`.

The repository tracks each agent skill once, in `.agents/skills/`. Codex, Cline and
other agents read that directory. Claude Code reads only `.claude/skills/`. So
`.claude/skills/` holds one symlink for each skill, for example
`.claude/skills/cluedoc` to `../../.agents/skills/cluedoc`.

The Skills section of `AGENTS.md` holds the table of the skills and their versions.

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
copies the files from that tag and changes the version in the table of `AGENTS.md`.
The name `ponytail` updates both `ponytail` and `ponytail-review`. Read each new
`SKILL.md` before you commit it, because an agent follows each rule in it.

The `skill-updates` workflow runs `scripts/check-skill-updates` each Monday. You can
also start it by hand. The script compares each tag in that table with the latest
upstream release. For each new release, it opens one issue. It does not open a second
issue for the same repository and tag, even after someone closes the first issue.
