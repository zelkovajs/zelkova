#!/usr/bin/env node
// Check that each published package has the version of the release tag.
//
// Usage: node scripts/release-check.mjs [<tag>]
//
// With a tag such as `v0.1.0`, each package under packages/ and the root
// package.json must have the version `0.1.0`. Without a tag, they must all have
// the version of the root package.json. The release workflow runs this script
// before it packs the packages. The script prints each problem and exits 1.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => JSON.parse(readFileSync(`${root}${path}`, 'utf8'));

export function releaseProblems(tag, rootPackage, packages) {
  const problems = [];
  let expected = rootPackage.version;
  if (tag !== undefined) {
    const match = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag);
    if (!match) return [`The tag "${tag}" is not in the form vX.Y.Z.`];
    expected = match[1];
    if (rootPackage.version !== expected) {
      problems.push(`The root package.json has the version ${rootPackage.version}, not ${expected}.`);
    }
  }
  for (const pkg of packages) {
    if (pkg.private) problems.push(`${pkg.name} is private, but it is under packages/.`);
    if (pkg.version !== expected) problems.push(`${pkg.name} has the version ${pkg.version}, not ${expected}.`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const packages = readdirSync(`${root}packages`)
    .sort()
    .map((dir) => read(`packages/${dir}/package.json`));
  const rootPackage = read('package.json');
  const problems = releaseProblems(process.argv[2], rootPackage, packages);
  for (const problem of problems) console.error(`release-check: ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`release-check: ${packages.length} packages have the version ${rootPackage.version}.`);
}
