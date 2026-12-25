# Contributing to Zelkova

Thank you for your help. This file is the short guide for a person. `AGENTS.md`
holds the full rules. The coding agents follow those rules, and they apply to each
contributor.

The documentation website is at <https://zelkovajs.com/>.

## Report a bug or propose a feature

Open a GitHub issue first. Do not start with a pull request.

- For a bug, state the version of Zelkova and of Node.js. Give the steps, the result
  that you expected and the result that you got.
- For a feature, state the problem that it solves. State what "done" means.

Search the open issues before you open a new one.

## Report a security problem

Do not report a security problem in a public issue. Use "Report a vulnerability" on
the Security tab of the repository. GitHub then sends the report privately to the
maintainers.

## Set up the repository

You need Node.js 24 or later and pnpm 11.28.5. The `packageManager` field in
`package.json` sets the pnpm version. The git hooks also need `python3`.

1. Fork the repository, and clone your fork.
2. Install the dependencies:

       pnpm install

   The `prepare` script then sets `core.hooksPath` to `.githooks`. Git then runs the
   hooks of the repository.

3. Check the setup. This command prints `.githooks`:

       git config core.hooksPath

These commands run the checks by hand:

    pnpm lint          # lint the code
    pnpm test          # run the tests
    pnpm build         # build each package
    pnpm typecheck     # check the types
    pnpm docs:build    # build the documentation website
    pnpm docs:dev      # serve the documentation website on localhost

`docs/site/README.md` states how to add a page to the documentation website.

## Send a change

1. Find or open the issue for the change. Write a comment on it to tell the
   maintainers that you work on it.
2. Create a branch from `staging`, not from `main`. Name it
   `<type>/<issue>-<slug>`, for example `fix/42-empty-login`. The types are `feat`,
   `fix`, `docs`, `refactor`, `test` and `chore`.
3. Make the smallest change that solves the issue. Put other work in a different
   issue.
4. Commit the change. The pre-commit hook runs the lint and the tests that
   import a changed file.
5. Push the branch. The pre-push hook checks the branch name. It then runs the build,
   the typecheck, the documentation build and all the tests.
6. Open a pull request to `staging`. Use the title `<type>: <summary> (#<issue>)`.
7. In the body, state what changed, why it changed and how you tested it. Add
   `Closes #<issue>`.

After the merge, a GitHub workflow deletes your task branch on `origin`. Do not push
more commits to that branch.

Do not skip a hook with `--no-verify`. No GitHub workflow checks a pull request, so
the hooks are the only automatic checks.

If a change alters user-visible behaviour, update the documentation website in the
same pull request. The source of the website is in `docs/site/`.

## Writing style

Write in ASD Simplified Technical English. The Writing style section of `AGENTS.md`
states the rules. They apply to a commit message, a pull request, an issue, a code
comment and the documentation. The pre-commit hook checks each Markdown file that you
change.

## Licence

Zelkova uses the Apache License 2.0. A contribution that you send is under the same
licence. `LICENSE` holds the full text.
