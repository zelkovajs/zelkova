"""Tests for the checks in .githooks/ and the scripts in scripts/.

Each test builds a temporary repository with a bare `origin` and a stub `gh`.
The stub logs each call and prints a canned answer. Nothing reaches GitHub.
"""
import fcntl
import json
import re
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ZERO = "0" * 40
GH_STUB = """#!/usr/bin/env python3
import json, os, subprocess, sys
args = " ".join(sys.argv[1:])
with open(os.environ["GH_LOG"], "a") as log:
    log.write(args + "\\n")
answers = json.load(open(os.environ["GH_ANSWERS"]))
for key, value in answers.items():
    if key in args:
        if isinstance(value, list):
            # A list holds the pages of a REST answer. Like gh, the stub reads
            # each page only with --paginate, and applies --jq to each page.
            pages = value if "--paginate" in sys.argv else value[:1]
            jq = sys.argv[sys.argv.index("--jq") + 1]
            for page in pages:
                subprocess.run(["jq", "-r", jq], input=json.dumps(page), text=True, check=True)
        else:
            print(value)
        break
else:
    # The real gh writes the error body to stdout and exits 1.
    if os.environ.get("GH_STRICT"):
        print('{"message":"Not Found","status":"404"}')
        sys.exit(1)
"""


# A hook exports GIT_DIR and GIT_INDEX_FILE. Without this filter, a test that runs
# inside the pre-commit hook changes the real repository.
CLEAN_ENV = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}


def run(cmd, cwd, stdin=None, env=None, check=False):
    env = CLEAN_ENV if env is None else env
    result = subprocess.run(cmd, cwd=cwd, input=stdin, capture_output=True, text=True,
                            env=env, shell=isinstance(cmd, str))
    if check and result.returncode:
        raise AssertionError(f"{cmd} failed: {result.stdout}{result.stderr}")
    return result


class Repo(unittest.TestCase):
    """A clone of a bare origin that holds a copy of the hooks and the scripts."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        origin, self.work = self.tmp / "origin.git", self.tmp / "work"
        run(["git", "init", "-q", "--bare", "-b", "staging", str(origin)], self.tmp, check=True)
        run(["git", "clone", "-q", str(origin), str(self.work)], self.tmp, check=True)
        shutil.copytree(ROOT / ".githooks", self.work / ".githooks",
                        ignore=shutil.ignore_patterns("tests", "__pycache__"))
        shutil.copytree(ROOT / "scripts", self.work / "scripts")
        # A project sets its own commands in the hooks. Those commands cannot run
        # in this empty repository, so the copies here clear them.
        for name in ("pre-commit", "pre-push"):
            hook = self.work / ".githooks" / name
            hook.write_text(re.sub(r"^(LINT|TEST|CHECK)_CMD=.*$", r'\1_CMD=""', hook.read_text(), flags=re.M))
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        (bin_dir / "gh").write_text(GH_STUB)
        (bin_dir / "gh").chmod(0o755)
        self.log, self.answers = self.tmp / "gh.log", self.tmp / "gh.json"
        self.answer({})
        self.env = dict(CLEAN_ENV, PATH=f"{bin_dir}:{os.environ['PATH']}",
                        GH_LOG=str(self.log), GH_ANSWERS=str(self.answers),
                        GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t",
                        GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
        for cmd in ("git checkout -q -b staging", "git add -A",
                    "git update-index --chmod=+x .githooks/pre-commit .githooks/pre-push",
                    "git commit -q --no-verify -m init", "git push -q --no-verify origin staging",
                    "git config core.hooksPath .githooks"):
            self.git(cmd, check=True)

    def answer(self, answers):
        # scripts/claim-issue needs a test plan in the issue body.
        answers = {"--json body": "## Tests\n\n- Unit: x", **answers}
        self.answers.write_text(json.dumps(answers))

    def git(self, cmd, cwd=None, **kw):
        return run(cmd, cwd or self.work, env=self.env, **kw)

    def head(self, branch):
        return self.git(f"git rev-parse {branch}", check=True).stdout.strip()

    def gh_calls(self):
        return self.log.read_text() if self.log.exists() else ""


class CheckCommit(Repo):
    def test_refuses_a_commit_on_staging(self):
        result = self.git("git commit -q --allow-empty -m x")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("do not commit on staging", result.stderr)

    def test_allows_a_commit_on_a_task_branch(self):
        self.git("git checkout -q -b fix/1-a", check=True)
        self.git("git commit -q --allow-empty -m x", check=True)


class TestCommand(Repo):
    """The hooks run TEST_CMD under one lock for all the worktrees."""

    def setUp(self):
        super().setUp()
        self.tree = self.tmp / "tree"
        self.git(f"git worktree add -q -b fix/1-a {self.tree}", check=True)
        # The stub writes one line for each argument. The full suite gets no argument.
        self.marker = self.tmp / "tests-ran"
        stub = self.tmp / "bin/run-stub"
        stub.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" >> {self.marker}\nexit ${{TEST_STATUS:-0}}\n')
        stub.chmod(0o755)
        for name in ("pre-commit", "pre-push"):
            hook = self.tree / ".githooks" / name
            hook.write_text(hook.read_text().replace('TEST_CMD=""', 'TEST_CMD="run-stub"'))
        self.git("git commit -q --no-verify -am hooks", cwd=self.tree, check=True)

    def stage(self, name):
        (self.tree / name).write_text("x")
        self.git(["git", "add", name], cwd=self.tree, check=True)

    def test_commit_gives_each_staged_file_to_the_tests(self):
        for name in ("a.ts", "old.ts"):
            self.stage(name)
        self.git("git commit -q --no-verify -m files", cwd=self.tree, check=True)
        self.git("git rm -q old.ts", cwd=self.tree, check=True)
        self.git("git mv a.ts moved.ts", cwd=self.tree, check=True)
        self.stage("with space.ts")
        (self.tree / "unstaged.ts").write_text("x")
        self.git("git commit -q -m x", cwd=self.tree, check=True)
        self.assertEqual(self.marker.read_text().splitlines(), ["moved.ts", "with space.ts"])

    def test_commit_with_no_remaining_file_runs_no_test(self):
        self.git("git commit -q --allow-empty -m x", cwd=self.tree, check=True)
        self.assertFalse(self.marker.exists())

    def test_failed_test_stops_the_commit(self):
        self.stage("a.ts")
        result = self.git("TEST_STATUS=1 git commit -q -m x", cwd=self.tree)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(self.marker.exists())

    def test_push_runs_the_full_suite(self):
        result = self.git("TEST_STATUS=1 git push -q origin fix/1-a", cwd=self.tree)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.marker.read_text(), "\n")
        self.assertEqual(self.git("git ls-remote origin fix/1-a").stdout, "")
        self.git("git push -q origin fix/1-a", cwd=self.tree, check=True)
        # A push that sends no new commit runs no test.
        self.marker.unlink()
        self.git("git push -q origin fix/1-a:refs/heads/fix/1-b", cwd=self.tree, check=True)
        self.assertFalse(self.marker.exists())

    @unittest.skipUnless(shutil.which("flock"), "flock is not installed")
    def test_each_hook_waits_for_the_lock(self):
        for command in ("git commit -q -m x", "git push -q origin fix/1-a"):
            with self.subTest(command):
                self.stage("a.ts")
                self.marker.unlink(missing_ok=True)
                with open(self.work / ".git/test.lock", "w") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    err = self.tmp / "err"
                    with open(err, "w") as err_file:
                        hook = subprocess.Popen(command.split(), cwd=self.tree, env=self.env,
                                                stdout=subprocess.DEVNULL, stderr=err_file)
                    self.addCleanup(hook.kill)
                    # The hook runs the template checks first. Wait until it reaches the lock.
                    for _ in range(600):
                        if "waits for the lock" in err.read_text() or hook.poll() is not None:
                            break
                        time.sleep(0.1)
                    self.assertIn("waits for the lock", err.read_text())
                    time.sleep(0.5)
                    self.assertIsNone(hook.poll())
                    self.assertFalse(self.marker.exists())
                    fcntl.flock(lock, fcntl.LOCK_UN)
                    self.assertEqual(hook.wait(timeout=60), 0, err.read_text())
                self.assertTrue(self.marker.exists())

    def test_hook_runs_the_tests_without_flock(self):
        # A PATH that holds each command of the real PATH, but not flock.
        bin_dir = self.tmp / "noflock"
        bin_dir.mkdir()
        for directory in self.env["PATH"].split(":"):
            if not os.path.isdir(directory):
                continue
            for name in os.listdir(directory):
                if name != "flock" and not (bin_dir / name).exists():
                    (bin_dir / name).symlink_to(Path(directory) / name)
        self.stage("a.ts")
        env = dict(self.env, PATH=str(bin_dir))
        result = run("git commit -q -m x", self.tree, env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("flock is not installed", result.stderr)
        self.assertTrue(self.marker.exists())


class CheckPush(Repo):
    def check(self, line):
        return self.git("sh .githooks/check-push", stdin=line + "\n")

    def test_task_branch_passes(self):
        self.assertEqual(self.check(f"refs/heads/x {'a' * 40} refs/heads/fix/12-a-b {ZERO}").returncode, 0)

    def test_bad_branch_name_fails(self):
        for name in ("my-branch", "fix/a-b", "feature/1-a", "fix/1-A"):
            self.assertNotEqual(self.check(f"refs/heads/x {'a' * 40} refs/heads/{name} {ZERO}").returncode, 0, name)

    def test_deletion_of_protected_branch_fails(self):
        for name in ("main", "staging"):
            self.assertNotEqual(self.check(f"(delete) {ZERO} refs/heads/{name} {'b' * 40}").returncode, 0)

    def test_update_of_protected_branch_fails(self):
        self.assertNotEqual(self.check(f"refs/heads/x {'a' * 40} refs/heads/main {'b' * 40}").returncode, 0)

    def test_creation_of_protected_branch_passes(self):
        self.assertEqual(self.check(f"refs/heads/x {'a' * 40} refs/heads/main {ZERO}").returncode, 0)

    def test_claim_ref_tag_and_deletion_pass(self):
        for line in (f"x {'a' * 40} refs/claims/3 {ZERO}", f"x {'a' * 40} refs/tags/v1.0.0 {ZERO}",
                     f"(delete) {ZERO} refs/heads/anything {'b' * 40}"):
            self.assertEqual(self.check(line).returncode, 0, line)

    def test_pre_push_hook_refuses_a_bad_branch(self):
        self.git("git checkout -q -b wip", check=True)
        result = self.git("git push -q origin wip")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not match", result.stderr)


class CheckPr(unittest.TestCase):
    BODY = (
        "## What changed\n\nX.\n\n## Review\n\nOne round.\n\nTests:\n\n"
        "- empty login: test/login.test.ts\n\nCloses #42\n"
    )

    def check(self, title, head, base="staging", body=BODY):
        env = dict(CLEAN_ENV, PR_TITLE=title, PR_BODY=body, PR_BASE=base, PR_HEAD=head)
        return run(["sh", str(ROOT / ".githooks/check-pr")], ROOT, env=env)

    def test_valid_task_pr_passes(self):
        self.assertEqual(self.check("fix: handle an empty login (#42)", "fix/42-empty-login").returncode, 0)

    def test_crlf_body_passes(self):
        body = self.BODY.replace("\n", "\r\n")
        self.assertEqual(self.check("fix: h (#42)", "fix/42-x", body=body).returncode, 0)

    def test_no_behaviour_change_passes(self):
        body = "## Review\n\nOne round.\n\nNo behaviour change: docs only.\n\nCloses #42\n"
        self.assertEqual(self.check("docs: d (#42)", "docs/42-x", body=body).returncode, 0)

    def test_issue_reference_in_review_passes(self):
        body = "## Review\n#901 was a dependency.\nTests:\n- a: b\nCloses #42\n"
        self.assertEqual(self.check("fix: h (#42)", "fix/42-x", body=body).returncode, 0)

    def test_valid_release_and_hotfix_merge_pass(self):
        self.assertEqual(self.check("Release v1.2.3", "staging", "main", "").returncode, 0)
        self.assertEqual(self.check("Merge hotfix v1.2.4 into staging", "main", "staging", "").returncode, 0)
        body = self.BODY
        self.assertEqual(self.check("fix: x (#42)", "hotfix/42-x", "main", body).returncode, 0)

    def test_each_defect_fails(self):
        cases = {
            "wrong type": ("feat: handle (#42)", "fix/42-empty-login", "staging", self.BODY),
            "wrong issue": ("fix: handle (#43)", "fix/42-empty-login", "staging", self.BODY),
            "no issue": ("fix: handle", "fix/42-empty-login", "staging", self.BODY),
            "no closes": ("fix: h (#42)", "fix/42-x", "staging", "## Review\n"),
            "closes other": ("fix: h (#42)", "fix/42-x", "staging", "## Review\nCloses #420\n"),
            "no review": ("fix: h (#42)", "fix/42-x", "staging", "Closes #42\n"),
            "no test list": ("fix: h (#42)", "fix/42-x", "staging", "## Review\nOne round.\nCloses #42\n"),
            "empty test list": ("fix: h (#42)", "fix/42-x", "staging", "## Review\nTests:\nCloses #42\n"),
            "items after other text": (
                "fix: h (#42)", "fix/42-x", "staging",
                "## Review\nTests:\nnone yet\nFindings:\n- bug: fixed\nCloses #42\n",
            ),
            "no behaviour change outside review": (
                "fix: h (#42)", "fix/42-x", "staging",
                "## What changed\nNo behaviour change\n## Review\nOne round.\nCloses #42\n",
            ),
            "test list outside review": (
                "fix: h (#42)", "fix/42-x", "staging",
                "## Review\nOne round.\n## Notes\nTests:\n- a: b\nCloses #42\n",
            ),
            "bad branch": ("fix: h (#42)", "my-branch", "staging", self.BODY),
            "task to main": ("fix: h (#42)", "fix/42-x", "main", self.BODY),
            "hotfix to staging": ("fix: h (#42)", "hotfix/42-x", "staging", self.BODY),
            "bad release": ("Release 1.2", "staging", "main", ""),
        }
        for name, (title, head, base, body) in cases.items():
            self.assertNotEqual(self.check(title, head, base, body).returncode, 0, name)


class CheckSkills(Repo):
    def setUp(self):
        super().setUp()
        (self.work / ".agents/skills/s").mkdir(parents=True)
        (self.work / ".agents/skills/s/SKILL.md").write_text("text\n")
        (self.work / ".claude/skills").mkdir(parents=True)

    def check(self):
        return self.git("sh .githooks/check-skills").returncode

    def test_a_correct_symlink_passes(self):
        (self.work / ".claude/skills/s").symlink_to("../../.agents/skills/s")
        self.assertEqual(self.check(), 0)

    def test_a_missing_symlink_fails(self):
        self.assertNotEqual(self.check(), 0)

    def test_a_copy_in_place_of_a_symlink_fails(self):
        (self.work / ".claude/skills/s").mkdir()
        (self.work / ".claude/skills/s/SKILL.md").write_text("text\n")
        self.assertNotEqual(self.check(), 0)

    def test_a_symlink_to_a_different_target_fails(self):
        (self.work / ".claude/skills/s").symlink_to("../../.agents/skills/s")
        (self.work / ".claude/skills/t").symlink_to("../../.agents/skills/s")
        self.assertNotEqual(self.check(), 0)

    def test_a_skill_only_in_the_claude_dir_fails(self):
        (self.work / ".claude/skills/s").symlink_to("../../.agents/skills/s")
        (self.work / ".claude/skills/u").mkdir()
        self.assertNotEqual(self.check(), 0)


class LintProse(Repo):
    def lint_all(self, text):
        path = self.work / "doc.md"
        path.write_text(text)
        return self.git([sys.executable, ".githooks/lint-prose", "--all", "doc.md"])

    def test_each_pattern_fails(self):
        for text in ("The file is needed by the build.", "You are seeing the result.",
                     "Read the file before answering.", " ".join(["word"] * 26) + ".",
                     "Merge the pull request, on the condition that the checks pass.",
                     "Tell the user, if the hook prints a warning."):
            self.assertNotEqual(self.lint_all(text + "\n").returncode, 0, text)

    def test_clean_text_code_and_tables_pass(self):
        text = ("Run the tests. Read the warning before you start.\n\n"
                "If the checks pass, merge the pull request.\n\n"
                "    the file is needed by the build\n\n"
                "| is needed | before answering |\n| --- | --- |\n\n"
                "Use `is_building` as it is.\n\n"
                "`docs/releasing.md` states the group of breaking changes.\n")
        result = self.lint_all(text)
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_staged_mode_reads_a_name_with_a_space_or_non_ascii(self):
        self.git("git checkout -q -b docs/1-a", check=True)
        for name in ("my doc.md", "caf\u00e9.md"):
            (self.work / name).write_text("The tests are run.\n")
        self.git("git add -A", check=True)
        result = self.git([sys.executable, ".githooks/lint-prose"])
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("my doc.md:1", result.stdout)
        self.assertIn("caf\u00e9.md:1", result.stdout)

    def test_staged_mode_passes_a_pure_rename_and_checks_new_lines(self):
        self.git("git checkout -q -b docs/1-a", check=True)
        old = "\n\n".join(f"The old text {i} was written badly." for i in range(5)) + "\n"
        (self.work / "a.md").write_text(old)
        self.git("git add a.md && git commit -q --no-verify -m a", check=True)
        self.git("mkdir d && git mv a.md d/a.md", check=True)
        result = self.git([sys.executable, ".githooks/lint-prose"])
        self.assertEqual(result.returncode, 0, result.stdout)
        with open(self.work / "d/a.md", "a") as handle:
            handle.write("\nThe tests are run.\n")
        self.git("git add -A", check=True)
        result = self.git([sys.executable, ".githooks/lint-prose"])
        self.assertEqual(result.stdout.splitlines(), [f"d/a.md:{old.count(chr(10)) + 2}: rule 4: passive voice 'are run'"])

    def test_staged_mode_checks_all_text_that_leaves_an_exempt_directory(self):
        self.git("git checkout -q -b docs/1-a", check=True)
        (self.work / ".claude/skills/s").mkdir(parents=True)
        (self.work / ".claude/skills/s/a.md").write_text("The old text was written badly.\n")
        self.git("git add -A && git commit -q --no-verify -m a", check=True)
        self.git("git mv .claude/skills/s/a.md a.md", check=True)
        result = self.git([sys.executable, ".githooks/lint-prose"])
        self.assertIn("a.md:1", result.stdout)

    def test_staged_mode_checks_all_text_of_a_file_renamed_to_markdown(self):
        self.git("git checkout -q -b docs/1-a", check=True)
        (self.work / "notes.txt").write_text("The tests are run.\n")
        self.git("git add -A && git commit -q --no-verify -m a", check=True)
        self.git("git mv notes.txt notes.md", check=True)
        self.assertIn("notes.md:1", self.git([sys.executable, ".githooks/lint-prose"]).stdout)

    def test_staged_mode_reads_a_glob_name_literally(self):
        self.git("git checkout -q -b docs/1-a", check=True)
        (self.work / "a.md").write_text("The old text was written badly.\n")
        self.git("git add -A && git commit -q --no-verify -m a", check=True)
        (self.work / "[ab].md").write_text("Run the tests.\n")
        self.git("git add -A", check=True)
        result = self.git([sys.executable, ".githooks/lint-prose"])
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_staged_mode_checks_only_added_lines(self):
        self.git("git checkout -q -b docs/1-a", check=True)
        (self.work / "doc.md").write_text("The old text was written badly.\n")
        self.git("git add doc.md && git commit -q --no-verify -m a", check=True)
        (self.work / "doc.md").write_text("The old text was written badly.\n\nRun the tests.\n")
        self.git("git add doc.md", check=True)
        self.assertEqual(self.git([sys.executable, ".githooks/lint-prose"]).returncode, 0)
        (self.work / "doc.md").write_text("The old text was written badly.\n\nThe tests are run.\n")
        self.git("git add doc.md", check=True)
        self.assertNotEqual(self.git([sys.executable, ".githooks/lint-prose"]).returncode, 0)


class UpdateSkill(Repo):
    TABLE = ("| `cluedoc` | x | tag `v1.0.0` |\n"
             "| `ponytail` | x | tag `v1.0.0` |\n"
             "| `ponytail-review` | x | tag `v1.0.0` |\n")

    def setUp(self):
        super().setUp()
        self.env["GH_STRICT"] = "1"
        (self.work / "AGENTS.md").write_text(self.TABLE)

    def b64(self, text):
        import base64
        return base64.b64encode(text.encode()).decode()

    def test_ponytail_updates_both_skills_in_the_agents_dir_and_the_table(self):
        self.answer({"git/ref/tags/v2.0.0": "refs/tags/v2.0.0",
                     "skills/ponytail/SKILL.md": self.b64("new ponytail\n"),
                     "skills/ponytail-review/SKILL.md": self.b64("new review\n"),
                     "LICENSE": self.b64("MIT\n")})
        result = self.git("sh scripts/update-skill ponytail v2.0.0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.work / ".agents/skills/ponytail/SKILL.md").read_text(), "new ponytail\n")
        self.assertEqual((self.work / ".agents/skills/ponytail-review/LICENSE").read_text(), "MIT\n")
        self.assertFalse((self.work / ".claude/skills").exists())
        table = (self.work / "AGENTS.md").read_text()
        self.assertIn("| `ponytail` | x | tag `v2.0.0` |", table)
        self.assertIn("| `ponytail-review` | x | tag `v2.0.0` |", table)
        self.assertIn("| `cluedoc` | x | tag `v1.0.0` |", table)

    def test_cluedoc_updates_the_agents_dir(self):
        self.answer({"git/ref/tags/v2.0.0": "refs/tags/v2.0.0", "SKILL.md": self.b64("new cluedoc\n")})
        self.git("sh scripts/update-skill cluedoc v2.0.0", check=True)
        self.assertEqual((self.work / ".agents/skills/cluedoc/SKILL.md").read_text(), "new cluedoc\n")
        self.assertFalse((self.work / ".claude/skills").exists())
        self.assertIn("| `cluedoc` | x | tag `v2.0.0` |", (self.work / "AGENTS.md").read_text())

    def test_missing_tag_or_empty_file_changes_nothing(self):
        for answers in ({}, {"git/ref/tags/v2.0.0": "refs/tags/v2.0.0"}):
            self.answer(answers)
            result = self.git("sh scripts/update-skill ponytail v2.0.0")
            self.assertNotEqual(result.returncode, 0, answers)
            self.assertIn("Nothing changed", result.stderr)
            self.assertFalse((self.work / ".agents/skills/ponytail").exists())
            self.assertEqual((self.work / "AGENTS.md").read_text(), self.TABLE)


class CheckSkillUpdates(Repo):
    TABLE = ("| `a` | [x/a](https://github.com/x/a) | tag `v1.0.0` |\n"
             "| `b` | [x/b](https://github.com/x/b) | tag `v1.0.0` |\n"
             "| `b-review` | [x/b](https://github.com/x/b) | tag `v1.0.0` |\n")

    def setUp(self):
        super().setUp()
        (self.work / "AGENTS.md").write_text(self.TABLE)

    def creates(self):
        return [line for line in self.gh_calls().splitlines() if line.startswith("issue create")]

    def test_new_release_opens_one_issue_for_each_repository(self):
        self.answer({"repos/x/a/releases/latest": "v1.0.0", "repos/x/b/releases/latest": "v2.0.0"})
        result = self.git("sh scripts/check-skill-updates")
        self.assertEqual(result.returncode, 0, result.stderr)
        creates = self.creates()
        self.assertEqual(len(creates), 1, creates)
        self.assertIn("--title Update the b skill to v2.0.0", creates[0])
        self.assertIn("scripts/update-skill b v2.0.0", self.gh_calls())
        self.assertIn("## Tests", self.gh_calls())

    def test_existing_issue_on_a_later_page_stops_a_duplicate(self):
        title = "Update the b skill to v2.0.0"
        pages = [[{"title": "new issue"}], [{"title": "old issue"}, {"title": title}]]
        self.answer({"repos/x/a/releases/latest": "v1.0.0", "repos/x/b/releases/latest": "v2.0.0",
                     "/issues?state=all": pages})
        self.git("sh scripts/check-skill-updates", check=True)
        self.assertEqual(self.creates(), [])
        self.assertNotIn("--search", self.gh_calls())

    def test_pull_request_with_the_title_does_not_stop_the_issue(self):
        pr = {"title": "Update the b skill to v2.0.0", "pull_request": {}}
        self.answer({"repos/x/a/releases/latest": "v1.0.0", "repos/x/b/releases/latest": "v2.0.0",
                     "/issues?state=all": [[pr]]})
        self.git("sh scripts/check-skill-updates", check=True)
        self.assertEqual(len(self.creates()), 1)

    def test_similar_issue_title_does_not_stop_the_issue(self):
        self.answer({"repos/x/a/releases/latest": "v1.0.0", "repos/x/b/releases/latest": "v2.0.0",
                     "/issues?state=all": "Update the b skill to v2.0.0-rc1"})
        self.git("sh scripts/check-skill-updates", check=True)
        self.assertEqual(len(self.creates()), 1)

    def test_failed_release_read_fails_and_still_checks_the_others(self):
        self.answer({"repos/x/b/releases/latest": "v2.0.0"})
        result = self.git("sh scripts/check-skill-updates")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("x/a", result.stderr)
        self.assertEqual(len(self.creates()), 1)

    def test_failed_issue_create_fails_and_still_checks_the_others(self):
        self.env["GH_STRICT"] = "1"
        self.answer({"repos/x/a/releases/latest": "v2.0.0", "repos/x/b/releases/latest": "v2.0.0",
                     "/issues?state=all": ""})
        result = self.git("sh scripts/check-skill-updates")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(self.creates()), 2)


class Gitignore(unittest.TestCase):
    def test_gitignore_holds_the_worktrees(self):
        lines = (ROOT / ".gitignore").read_text().split()
        self.assertTrue({".worktrees", ".worktrees/", "/.worktrees/"} & set(lines))


class CheckLicences(unittest.TestCase):
    """scripts/check-licences with a stub `pnpm` that prints a fixture list."""

    LOCK = "packages:\n  '@dbos-inc/dbos-sdk@5.7.0':\n    peerDependencies:\n      '@dbos-inc/dbos-enterprise': ~5.7.0\n"

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        (self.tmp / "scripts").mkdir()
        shutil.copy(ROOT / "scripts/check-licences", self.tmp / "scripts")
        (self.tmp / "bin").mkdir()
        pnpm = self.tmp / "bin" / "pnpm"
        pnpm.write_text(f"#!/bin/sh\ncat '{self.tmp / 'licences.json'}'\n")
        pnpm.chmod(0o755)
        self.env = dict(CLEAN_ENV, PATH=f"{self.tmp / 'bin'}:{os.environ['PATH']}")

    def check(self, packages, lock=LOCK):
        """Run the check on [(name, version, licence)]."""
        groups = {}
        for name, version, licence in packages:
            groups.setdefault(licence, []).append({"name": name, "versions": [version], "license": licence})
        (self.tmp / "licences.json").write_text(json.dumps(groups))
        (self.tmp / "pnpm-lock.yaml").write_text(lock)
        return run(["node", "scripts/check-licences"], self.tmp, env=self.env)

    def test_allowed_licences_and_the_exception_pass(self):
        result = self.check([("a", "1.0.0", "MIT"), ("b", "1.0.0", "Apache-2.0 AND MIT"),
                             ("c", "1.0.0", "(MIT OR CC0-1.0)"), ("d", "1.0.0", "GPL-3.0 OR MIT"),
                             ("url-template", "2.0.8", "BSD")])
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_gpl_fails_and_names_the_package_version_and_licence(self):
        result = self.check([("a", "1.0.0", "MIT"), ("bad-gpl", "1.2.3", "GPL-3.0")])
        self.assertEqual(result.returncode, 1)
        self.assertIn("bad-gpl@1.2.3: GPL-3.0", result.stderr)
        self.assertNotIn("a@1.0.0", result.stderr)

    def test_each_bad_licence_fails(self):
        for licence in ("MIT AND GPL-3.0", "Unknown", "", "MIT AND", "(MIT", "MIT)",
                        "Apache-2.0 WITH LLVM-exception", "MIT OR"):
            result = self.check([("p", "1.0.0", licence)])
            self.assertEqual(result.returncode, 1, licence)
            self.assertIn("p@1.0.0", result.stderr, licence)

    def test_exception_covers_only_its_name_and_range(self):
        for name, version in (("url-template", "2.0.9"), ("url-template", "2.0.8-rc.1"), ("other", "2.0.8")):
            result = self.check([(name, version, "BSD")])
            self.assertEqual(result.returncode, 1, name)
            self.assertIn(f"{name}@{version}: BSD", result.stderr)

    def test_lockfile_with_dbos_enterprise_fails(self):
        lock = self.LOCK + "  '@dbos-inc/dbos-enterprise@5.7.0':\n    resolution: {}\n"
        result = self.check([("a", "1.0.0", "MIT")], lock)
        self.assertEqual(result.returncode, 1)
        self.assertIn("@dbos-inc/dbos-enterprise", result.stderr)


class ClaimIssue(Repo):
    def test_claim_creates_ref_label_comment_worktree_and_branch(self):
        result = self.git("sh scripts/claim-issue 7 fix empty-login")
        self.assertEqual(result.returncode, 0, result.stderr)
        heads = self.git("git ls-remote origin", check=True).stdout
        self.assertIn("refs/claims/7", heads)
        self.assertIn("refs/heads/fix/7-empty-login", heads)
        self.assertTrue((self.work / ".worktrees/7-empty-login").is_dir())
        calls = self.gh_calls()
        self.assertIn("issue edit 7 --add-label in-progress", calls)
        self.assertIn("Claimed. Branch: fix/7-empty-login.", calls)

    def test_second_claim_fails_and_changes_nothing(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        self.log.write_text("")
        result = self.git("sh scripts/claim-issue 7 fix b")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Branch: fix/7-a", result.stderr)
        self.assertNotIn("issue edit", self.gh_calls())

    def test_label_or_blocker_stops_the_claim(self):
        for answers in ({"--json labels": "in-progress"}, {"--json blockedBy": "5"}):
            self.answer(answers)
            self.assertNotEqual(self.git("sh scripts/claim-issue 7 fix a").returncode, 0, answers)
        self.assertNotIn("refs/claims", self.git("git ls-remote origin", check=True).stdout)

    def test_missing_or_empty_test_plan_keeps_the_claim_and_exits_3(self):
        for issue, body in ((7, "No plan."), (8, "## Tests\n\n## Next\n\n- a"), (9, "## Testing\n\n- a")):
            self.answer({"--json body": body})
            result = self.git(f"sh scripts/claim-issue {issue} fix a")
            self.assertEqual(result.returncode, 3, body)
            self.assertIn("no '## Tests' part", result.stderr)
            self.assertIn(f"refs/claims/{issue}", self.git("git ls-remote origin", check=True).stdout)
            self.assertTrue((self.work / f".worktrees/{issue}-a").is_dir())
            self.assertTrue(result.stdout.strip().endswith(f".worktrees/{issue}-a"))
        self.assertIn("issue edit 9 --add-label in-progress", self.gh_calls())

    def test_plan_check_runs_after_the_owner_checks(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        self.answer({"--json body": "No plan."})
        result = self.git("sh scripts/claim-issue 7 fix b")
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("Tests", result.stderr)

    def test_unreadable_issue_body_keeps_the_claim_and_exits_3(self):
        hook = self.tmp / "bin/gh"
        hook.write_text(GH_STUB.replace("args = ", "args = sys.exit(1) if 'json body' in ' '.join(sys.argv) else None\nargs = "))
        result = self.git("sh scripts/claim-issue 7 fix a")
        self.assertEqual(result.returncode, 3)
        self.assertIn("cannot read the issue", result.stderr)
        self.assertIn("refs/claims/7", self.git("git ls-remote origin", check=True).stdout)

    def test_test_plan_with_crlf_line_ends_passes(self):
        self.answer({"--json body": "Text.\r\n\r\n## Tests\r\n\r\n- Unit: x\r\n"})
        result = self.git("sh scripts/claim-issue 7 fix a")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_failed_push_is_not_a_lost_race(self):
        hook = self.tmp / "origin.git/hooks/pre-receive"
        hook.write_text("#!/bin/sh\n! grep -q refs/claims/\n")
        hook.chmod(0o755)
        result = self.git("sh scripts/claim-issue 7 fix a")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Nobody holds the claim", result.stderr)

    def test_claim_skips_check_cmd_and_a_new_commit_runs_it(self):
        hook = self.work / ".githooks/pre-push"
        hook.write_text(hook.read_text().replace('CHECK_CMD=""', 'CHECK_CMD="false"'))
        self.git("git commit -q --no-verify -am x", check=True)
        self.git("git push -q --no-verify origin staging", check=True)
        result = self.git("sh scripts/claim-issue 7 fix a")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("refs/heads/fix/7-a", self.git("git ls-remote origin", check=True).stdout)
        tree = self.work / ".worktrees/7-a"
        self.git("git commit -q --no-verify --allow-empty -m y", cwd=tree, check=True)
        self.assertNotEqual(self.git("git push -q", cwd=tree).returncode, 0)

    def test_failed_branch_push_removes_the_new_worktree(self):
        hook = self.tmp / "origin.git/hooks/pre-receive"
        hook.write_text("#!/bin/sh\n! grep -q refs/heads/fix/\n")
        hook.chmod(0o755)
        result = self.git("sh scripts/claim-issue 7 fix a")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("refs/claims/7", self.git("git ls-remote origin", check=True).stdout)
        self.assertIn("you hold the claim on #7", result.stderr)
        self.assertFalse((self.work / ".worktrees/7-a").exists())
        self.assertNotIn("fix/7-a", self.git("git branch", check=True).stdout)

    def test_existing_local_branch_stops_the_claim_and_stays(self):
        self.git("git branch fix/7-a", check=True)
        result = self.git("sh scripts/claim-issue 7 fix a")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("fix/7-a", self.git("git branch", check=True).stdout)
        self.assertNotIn("refs/claims/7", self.git("git ls-remote origin", check=True).stdout)

    def test_failure_after_the_claim_tells_the_owner(self):
        (self.work / ".worktrees/7-a").mkdir(parents=True)
        (self.work / ".worktrees/7-a/x").write_text("x")
        result = self.git("sh scripts/claim-issue 7 fix a")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("you hold the claim on #7", result.stderr)


class AbandonIssue(Repo):
    def refs(self):
        return self.git("git ls-remote origin", check=True).stdout

    def test_abandon_frees_the_issue_for_a_new_claim(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        result = self.git("sh scripts/abandon-issue 7")
        self.assertEqual(result.returncode, 0, result.stderr)
        refs = self.refs()
        for gone in ("refs/claims/7", "fix/7-a", "refs/abandoned/"):
            self.assertNotIn(gone, refs)
        self.assertFalse((self.work / ".worktrees/7-a").exists())
        self.assertNotIn("fix/7-a", self.git("git branch", check=True).stdout)
        self.assertIn("--remove-label in-progress", self.gh_calls())
        result = self.git("sh scripts/claim-issue 7 fix b")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_new_commits_are_saved_and_named_in_a_comment(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        tree = self.work / ".worktrees/7-a"
        self.git("git commit -q --no-verify --allow-empty -m work", cwd=tree, check=True)
        sha = self.git("git rev-parse HEAD", cwd=tree, check=True).stdout.strip()
        result = self.git("sh scripts/abandon-issue 7")
        self.assertEqual(result.returncode, 0, result.stderr)
        refs = self.refs()
        self.assertIn(f"{sha}\trefs/abandoned/7/{sha}", refs)
        self.assertNotIn("fix/7-a", refs)
        self.assertIn(f"refs/abandoned/7/{sha}", self.gh_calls())

    def test_dirty_worktree_stops_and_changes_nothing(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        (self.work / ".worktrees/7-a/new.txt").write_text("x")
        self.log.write_text("")
        result = self.git("sh scripts/abandon-issue 7")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Nothing changed", result.stderr)
        refs = self.refs()
        self.assertIn("refs/claims/7", refs)
        self.assertIn("refs/heads/fix/7-a", refs)
        self.assertTrue((self.work / ".worktrees/7-a").is_dir())
        self.assertEqual(self.gh_calls(), "")


class FinishPr(Repo):
    def test_merged_pr_cleans_up_everything(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        self.answer({"--json state,headRefName": f"MERGED fix/7-a staging {self.head('fix/7-a')}",
                     "--json state --jq": "OPEN"})
        result = self.git("sh scripts/finish-pr 9")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("7-a", self.git("git ls-remote origin", check=True).stdout)
        self.assertNotIn("fix/7-a", self.git("git branch", check=True).stdout)
        self.assertFalse((self.work / ".worktrees/7-a").exists())
        calls = self.gh_calls()
        self.assertIn("--remove-label in-progress", calls)
        self.assertIn("issue close 7", calls)

    def test_release_or_hotfix_merge_pr_keeps_the_protected_branch(self):
        self.git("git push -q origin staging:main", check=True)
        for answer in ("MERGED main staging", "MERGED staging main"):
            self.answer({"--json state,headRefName": answer})
            self.assertNotEqual(self.git("sh scripts/finish-pr 9").returncode, 0, answer)
        heads = self.git("git ls-remote --heads origin", check=True).stdout
        self.assertIn("refs/heads/main", heads)
        self.assertIn("refs/heads/staging", heads)

    def test_unpushed_commit_keeps_the_branch(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        pushed = self.head("fix/7-a")
        self.git("git commit -q --no-verify --allow-empty -m fix", cwd=self.work / ".worktrees/7-a", check=True)
        self.answer({"--json state,headRefName": f"MERGED fix/7-a staging {pushed}"})
        result = self.git("sh scripts/finish-pr 9")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("fix/7-a", self.git("git branch", check=True).stdout)

    def test_pr_head_ahead_of_the_local_branch_passes(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        tree = self.work / ".worktrees/7-a"
        self.git("git commit -q --no-verify --allow-empty -m suggestion", cwd=tree, check=True)
        self.git("git push -q --no-verify origin fix/7-a", cwd=tree, check=True)
        ahead = self.head("fix/7-a")
        self.git("git reset -q --hard HEAD~1", cwd=tree, check=True)
        self.answer({"--json state,headRefName": f"MERGED fix/7-a staging {ahead}"})
        result = self.git("sh scripts/finish-pr 9")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_merged_hotfix_pr_into_main_cleans_up(self):
        self.git("git push -q --no-verify origin staging:main", check=True)
        self.git("sh scripts/claim-issue 7 hotfix a", check=True)
        self.answer({"--json state,headRefName": f"MERGED hotfix/7-a main {self.head('hotfix/7-a')}",
                     "--json state --jq": "OPEN"})
        result = self.git("sh scripts/finish-pr 9")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("7-a", self.git("git ls-remote origin", check=True).stdout)
        self.assertFalse((self.work / ".worktrees/7-a").exists())
        self.assertIn("issue close 7", self.gh_calls())

    def test_open_pr_or_dirty_worktree_keeps_the_branch(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        self.answer({"--json state,headRefName": f"OPEN fix/7-a staging {self.head('fix/7-a')}"})
        self.assertNotEqual(self.git("sh scripts/finish-pr 9").returncode, 0)
        self.answer({"--json state,headRefName": f"MERGED fix/7-a staging {self.head('fix/7-a')}"})
        (self.work / ".worktrees/7-a/new.txt").write_text("x")
        self.assertNotEqual(self.git("sh scripts/finish-pr 9").returncode, 0)
        self.assertIn("refs/heads/fix/7-a", self.git("git ls-remote origin", check=True).stdout)

    def test_a_branch_that_the_workflow_deleted_first_passes(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        self.answer({"--json state,headRefName": f"MERGED fix/7-a staging {self.head('fix/7-a')}",
                     "--json state --jq": "OPEN"})
        self.git("git push -q --no-verify origin --delete fix/7-a", check=True)
        result = self.git("sh scripts/finish-pr 9")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("stale info", result.stderr)
        self.assertIn("issue close 7", self.gh_calls())

    def test_a_new_commit_on_origin_stops_before_the_cleanup(self):
        self.git("sh scripts/claim-issue 7 fix a", check=True)
        merged = self.head("fix/7-a")
        self.git("git commit -q --no-verify --allow-empty -m new", check=True)
        self.git("git push -q --no-verify origin HEAD:refs/heads/fix/7-a", check=True)
        self.answer({"--json state,headRefName": f"MERGED fix/7-a staging {merged}"})
        self.git("git reset -q --hard HEAD~1", check=True)
        result = self.git("sh scripts/finish-pr 9")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Look for new commits", result.stderr)
        self.assertTrue((self.work / ".worktrees/7-a").is_dir())
        self.assertIn("refs/heads/fix/7-a", self.git("git ls-remote origin", check=True).stdout)


class DeleteMergedBranch(Repo):
    def delete(self, branch, sha=None):
        return self.git(["sh", "scripts/delete-merged-branch", branch, sha or self.head("staging")])

    def push(self, *branches):
        for branch in branches:
            self.git(f"git push -q --no-verify origin staging:refs/heads/{branch}", check=True)

    def heads(self):
        out = self.git("git ls-remote --heads origin", check=True).stdout
        return {line.split("refs/heads/")[1] for line in out.splitlines()}

    def test_a_task_branch_and_a_hotfix_branch_go_away(self):
        self.push("fix/7-a", "hotfix/8-b", "fix/7-a-b")
        for branch in ("fix/7-a", "hotfix/8-b"):
            result = self.delete(branch)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.heads(), {"staging", "fix/7-a-b"})

    def test_a_protected_or_unknown_branch_stays(self):
        self.push("main", "gh-pages")
        for branch in ("main", "staging", "gh-pages"):
            result = self.delete(branch)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("Keep it", result.stdout)
        self.assertEqual(self.heads(), {"main", "staging", "gh-pages"})

    def test_a_branch_with_a_new_commit_stays(self):
        merged = self.head("staging")
        self.git("git commit -q --no-verify --allow-empty -m new", check=True)
        self.push("fix/7-a")
        result = self.delete("fix/7-a", merged)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("fix/7-a", self.heads())

    def test_a_branch_that_is_gone_passes(self):
        result = self.delete("fix/7-a")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_an_origin_that_does_not_answer_fails(self):
        self.git("git remote set-url origin /nowhere", check=True)
        self.assertNotEqual(self.delete("fix/7-a").returncode, 0)

    def test_the_workflow_runs_only_for_a_merge_in_this_repository(self):
        text = (ROOT / ".github/workflows/delete-merged-branch.yml").read_text()
        self.assertIn("    if: github.event.pull_request.merged && "
                      "github.event.pull_request.head.repo.full_name == github.repository\n", text)


if __name__ == "__main__":
    unittest.main()
