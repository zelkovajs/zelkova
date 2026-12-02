#!/usr/bin/env bash
# Stage each package tarball on npm. The `Stage on npm` job of
# .github/workflows/release.yml runs this script.
#
# Usage: bash scripts/release-stage.sh <tarball-folder>
#
# npm cannot stage a version of a package that it does not have. So the script
# asks npm for each package first. If npm answers 404, the script skips the
# package and states it in the log and in the job summary. A person then
# publishes the first version from the tarball. docs/releasing.md states how.
#
# The script tries each package, also after a failure. It exits 1 if a package
# that npm has fails to stage, or if the script cannot ask npm for a package.
set -u

folder="${1:?Usage: release-stage.sh <tarball-folder>}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# The npm config of setup-node holds a placeholder token, and the registry can
# refuse a read with that token. So `npm view` reads an empty user config.
anon="$work/anonymous.npmrc"
: > "$anon"

staged=()
skipped=()
failed=()

shopt -s nullglob
tarballs=("$folder"/*.tgz)
if [ ${#tarballs[@]} -eq 0 ]; then
  echo "::error::The folder $folder holds no tarball."
  exit 1
fi

for tarball in "${tarballs[@]}"; do
  file="$(basename "$tarball")"
  dir="$work/unpacked/${file%.tgz}"
  mkdir -p "$dir"
  if ! tar -xzf "$tarball" -C "$dir"; then
    echo "::error::The script cannot unpack $file."
    failed+=("$file (the script cannot unpack it)")
    continue
  fi
  name="$(node -p 'require(process.argv[1]).name' "$dir/package/package.json")"
  version="$(node -p 'require(process.argv[1]).version' "$dir/package/package.json")"

  if view="$(NPM_CONFIG_USERCONFIG="$anon" npm view "$name" name 2>&1)"; then
    :
  elif printf '%s' "$view" | grep -q 'E404'; then
    echo "::warning::npm does not have $name. The job did not stage $name@$version. Publish its first version by hand from the npm-tarballs artifact."
    skipped+=("$name@$version")
    continue
  else
    printf '%s\n' "$view"
    echo "::error::The script cannot ask npm for $name."
    failed+=("$name@$version (npm view failed)")
    continue
  fi

  # `npm stage publish` packs the current folder. The unpacked folder holds the
  # package.json that pnpm wrote, with real versions in place of `workspace:*`.
  echo "Stage $name@$version"
  if (cd "$dir/package" && npm stage publish --access public); then
    staged+=("$name@$version")
  else
    echo "::error::npm did not stage $name@$version."
    failed+=("$name@$version")
  fi
done

summary() {
  echo "## Stage on npm"
  echo
  echo "| Result | Package |"
  echo "| --- | --- |"
  local p
  for p in ${staged[@]+"${staged[@]}"}; do echo "| Staged | \`$p\` |"; done
  for p in ${skipped[@]+"${skipped[@]}"}; do echo "| Skipped: not on npm | \`$p\` |"; done
  for p in ${failed[@]+"${failed[@]}"}; do echo "| Failed | \`$p\` |"; done
  if [ ${#skipped[@]} -gt 0 ]; then
    echo
    echo "npm does not have each skipped package. Publish its first version by hand"
    echo "from the \`npm-tarballs\` artifact. Then add its trusted publisher."
    echo "\`docs/releasing.md\` states the steps."
  fi
  if [ ${#failed[@]} -gt 0 ]; then
    echo
    echo "Do not approve the staged versions of this release. Reject each one."
    echo "\`docs/releasing.md\` states the steps."
  fi
}

summary
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  summary >> "$GITHUB_STEP_SUMMARY"
fi

if [ ${#failed[@]} -gt 0 ]; then
  exit 1
fi
