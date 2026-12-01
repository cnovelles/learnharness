# Fork versions and releases (OrbiTutor desktop)

This file is only in the mobile fork (OrbiTutor). Upstream LearnHarness does not have it. For the build pipeline and the release workflow, read [Desktop builds and releases](desktop-release.md). <!-- rebrand-keep -->

## The version scheme

- The fork has its own [semver](https://semver.org) line. It does not use the upstream numbers. The first fork version is `0.8.0`. The upstream base of `0.8.0` is OrbiTutor `0.7.0`.
- The fork stays on `0.x` until the public launch. The launch release is `1.0.0`.
- Each release note names its OrbiTutor base, for example "Based on OrbiTutor 0.7.0".
- The iPhone app (`cnovelles/learnharness-mobile`) has its own version line. The two apps do not share a number. The pairing protocol number (`PROTOCOL` in the phone's `src/lib/pairing.ts`) decides which phone and Mac versions work together.
- The tag is `v<version>`, for example `v0.8.0`. The release workflow refuses a tag that is not equal to `v` + the `package.json` version.

How the next version comes from the commits (Conventional Commits):

| Commit | Before 1.0.0 | From 1.0.0 |
| --- | --- | --- |
| `fix:` | patch | patch |
| `feat:` | minor | minor |
| `feat!:` or `BREAKING CHANGE:` | minor | major |

## How a release starts

1. Merge commits into `mobile/phone-access`.
2. The `Release PR` workflow ([`release-please.yml`](../.github/workflows/release-please.yml)) keeps one release PR open. The PR changes the version in `package.json` and `package-lock.json` and adds the new section to `CHANGELOG.md`.
3. Read the release PR. Add the OrbiTutor base line to the new CHANGELOG section if the PR does not have it.
4. Merge the release PR. release-please then makes the tag and a DRAFT GitHub release (`draft` and `force-tag-creation` in [`release-please-config.json`](../release-please-config.json)). Nothing is public yet.
5. Build and add the installers to the draft (see "The installers" below). Then publish the draft by hand.

The first release uses `"release-as": "0.8.0"`. After the `0.8.0` release PR merges, remove `release-as` from the config, or each later release stays `0.8.0`. The changelog of `0.8.0` starts at upstream `v0.7.0` (`bootstrap-sha`), so it lists all fork commits.

## One-time setup

- In the repo settings, turn on "Allow GitHub Actions to create and approve pull requests" (Settings, Actions, General). Without it, the workflow cannot open the release PR. This is done (2026-11-30).

What a release cannot do by itself (checked 2026-11-30):

- Workflows get a read-only token by default. Only `release-please.yml` asks for write access, and its action is pinned to a commit SHA.
- A tag or a release that release-please makes starts no other workflow.
- The two "Notify website" workflows run only in the upstream repository (`if: github.repository == 'amosblomqvist/learnharness'`). A fork release cannot reach any website.
- The fork has no secrets. Thus no workflow can sign or notarize a Mac app.
- A workflow from an outside contributor's PR waits for the owner's approval and gets a read-only token. No workflow uses `pull_request_target`.

## The tag rule

The ruleset "release tags: protect" covers `refs/tags/v*`. It lets anyone with write access (release-please too) make a new `v*` tag. It blocks a change or a deletion of a `v*` tag, with no bypass. Thus a published version always points at the same commit.

- Do not push a `v*` tag by hand. release-please makes the tag when the release PR merges.
- A wrong tag stays. To fix a bad release, make a new patch release. Do not move the tag.

Known risk (accepted by the owner on 2026-11-30): `release.yml` (from upstream) starts on each `v*` tag that a person pushes, and it has no repository guard. Without secrets, its macOS job fails. Its Windows and Linux jobs can still upload unsigned installers to a GitHub release. Only accounts with write access can push a tag, and today that is only the owner. Upstream keeps the workflow, so the fork keeps the file unchanged and avoids sync conflicts. To close the risk, turn off `release.yml` in Settings, Actions (no file change). Close it before the fork adds collaborators or signing secrets.

## The installers

- The update feed is the fork's own GitHub Releases (`publish` in [`electron-builder.yml`](../electron-builder.yml), `owner: cnovelles`). A packaged fork app never reads upstream's releases.
- A tag that release-please makes with the default `GITHUB_TOKEN` does not start other workflows. Thus the tag does not start `release.yml`.
- The macOS job of `release.yml` needs a Developer ID certificate and notarization secrets. The fork does not have them yet. Until it does, build the Mac app locally and do not publish a Mac update feed.
- An auto-update needs `latest-mac.yml` and the ZIP in the release. A release without them gives an updater log line, and the app keeps working.

## Upstream syncs

Upstream also uses `v<version>` tags, and its numbers are different from the fork numbers. Thus a local clone must store upstream tags under `upstream/` (for example `upstream/v0.7.0`), so that they do not collide with fork tags of the same name:

```bash
git config remote.origin.tagOpt --no-tags
git config --add remote.origin.fetch '+refs/tags/*:refs/tags/upstream/*'
git fetch origin
```

- Do not run `git fetch origin --tags`.
- Do not push to `fork` with `--tags` or `--follow-tags`.

These fork lines can conflict at each upstream sync. Keep the fork side:

- `version` in `package.json` and `package-lock.json`.
- `homepage` in `package.json` and `owner` in the `publish` section of `electron-builder.yml`.

The fork-only files (`release-please-config.json`, `.release-please-manifest.json`, `.github/workflows/release-please.yml`, `CHANGELOG.md` and this file) do not conflict, because upstream does not have them.
