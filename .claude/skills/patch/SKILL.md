---
name: patch
description: Use when releasing a new patch version of SCI Companion for the web (GitHub release and the GitHub Pages site)
---

# Patch Release

Releases a new **patch** version: increments the last digit of the semver (e.g. `0.3.0` → `0.3.1`).

## Before you start

- Be on `main` with a clean working tree: everything that should be in the release is committed.
- `npm test` passes. If commands or formats of the CLI changed, `node scripts/gen-skill-reference.mjs` has been run (a test fails otherwise).
- `npm run build` succeeds.

## Steps

### 1. Determine next version

Read `package.json` for `"version": "X.Y.Z"`. Next version is `X.Y.(Z+1)`.

### 2. Update version

Set the version in `package.json` and `package-lock.json`. The command also rewrites `src/app/version.js`, which the app shows beside its name (`scripts/sync-version.mjs`; `test/version.test.js` fails if it differs):

```bash
npm version X.Y.(Z+1) --no-git-tag-version
```

### 3. Update CHANGELOG.md

Prepend a new section at the top (after the `# Changelog` heading; if there is an `## Unreleased` section, its entries move into the new one) for the new version:

```markdown
## X.Y.(Z+1) — YYYY-MM-DD

### Bug fixes
...

### Improvements (if applicable)
...
```

Summarise commits since the previous tag, in terms of what someone using the app or the command line will notice:

```bash
git log vX.Y.Z..HEAD --oneline
```

### 4. Update RELEASE.md

Replace the entire contents of `RELEASE.md` with only the body of the new changelog entry (the sections under the new version heading). **No top-level header** — start directly with `## Bug fixes` or equivalent. This file becomes the text of the GitHub release.

### 5. Commit and tag

```bash
git add package.json package-lock.json src/app/version.js CHANGELOG.md RELEASE.md
git commit -m "Release vX.Y.(Z+1): <one-line summary>"
git tag -a vX.Y.(Z+1) HEAD -m "<same one-line summary>"
git push origin main --follow-tags
```

The tag **must point to HEAD** (the release commit: the workflows check that the tag equals the version in `package.json`, and publish `RELEASE.md` as it is in that commit).

## What happens next

Pushing the tag triggers:
- `release.yml` → runs the tests, then creates a GitHub release named after the tag with `RELEASE.md` as its notes
- `pages.yml` → when that has succeeded, builds the tagged commit and deploys it to GitHub Pages (https://stefanwebb.github.io/sci-companion-web/). The site changes only here: pushes to `main` without a tag run the tests (`ci.yml`) and publish nothing.

Check both with `gh run list --limit 5` (or `gh run watch`). If the release workflow fails, nothing was published: fix the problem, delete the tag locally and on the remote (`git tag -d vX.Y.(Z+1) && git push origin :refs/tags/vX.Y.(Z+1)`) and tag the fixed commit again. To publish an existing release again without a new version: `gh workflow run pages.yml -f tag=vX.Y.Z`.
