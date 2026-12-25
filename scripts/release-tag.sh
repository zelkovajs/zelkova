#!/usr/bin/env bash
# Tag the checked-out merge commit of a release pull request, create the GitHub
# release and start release.yml on the tag. .github/workflows/release-tag.yml
# runs this script.
#
# The script reads PR_TITLE and PR_BODY from the environment. `gh` needs
# GH_TOKEN and GH_REPO.
#
# A second run continues after a failure: it keeps a tag and a release that exist.
# The script never moves a tag.
set -euo pipefail

if [[ ! "$PR_TITLE" =~ ^Release\ (v[0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
  echo "::error::The title of the pull request is not in the form 'Release vX.Y.Z'. The script created no tag."
  exit 1
fi
tag="${BASH_REMATCH[1]}"
sha="$(git rev-parse HEAD)"

# A pushed tag stays, so check the versions before the push.
node "$(dirname "$0")/release-check.mjs" "$tag"

# For an annotated tag, the last line is the peeled ref: the commit of the tag.
tagged="$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" | tail -n 1 | cut -f 1)"
if [ -z "$tagged" ]; then
  git -c user.name='github-actions[bot]' \
    -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    tag -a "$tag" "$sha" -m "Release $tag"
  git push origin "refs/tags/$tag"
elif [ "$tagged" != "$sha" ]; then
  echo "::error::The tag $tag points at $tagged, not at the merge commit $sha."
  exit 1
fi

if ! gh release view "$tag" >/dev/null 2>&1; then
  # The attribution lines of Claude Code are not release notes. The second sed
  # removes the `---` that came before them at the end.
  printf '%s\n' "$PR_BODY" | tr -d '\r' |
    sed -E '/^<!-- claude-projects-attribution:/d; /^_Requested by \*\*/d; /^(🤖 |_)Generated (with|by) \[Claude Code\]/d; /^https:\/\/claude\.ai\/code\/session_/d' |
    sed -E ':a; N; $!ba; s/\n\n+---\n*$/\n/' |
    gh release create "$tag" --verify-tag --title "$tag" --notes-file -
fi

# A tag that GITHUB_TOKEN pushes starts no workflow. A workflow_dispatch does.
gh workflow run release.yml --ref "$tag"
echo "The script tagged $sha with $tag and started release.yml."
