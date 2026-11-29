# Fork versions and releases (OrbiTutor desktop)

This file is only in the mobile fork. Upstream LearnHarness does not have it. For the build pipeline and the release workflow, read [Desktop builds and releases](desktop-release.md).

## The version scheme

- The fork has its own [semver](https://semver.org) line. It does not use the upstream numbers. The first fork version is `0.8.0`. The upstream base of `0.8.0` is LearnHarness `0.7.0`.
- The fork stays on `0.x` until the public launch. The launch release is `1.0.0`.
- Each release note names its LearnHarness base, for example "Based on LearnHarness 0.7.0".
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
3. Read the release PR. Add the LearnHarness base line to the new CHANGELOG section if the PR does not have it.
4. Merge the release PR. release-please then makes the tag and a DRAFT GitHub release (`draft` and `force-tag-creation` in [`release-please-config.json`](../release-please-config.json)). Nothing is public yet.
5. Build and add the installers to the draft (see "The installers" below). Then publish the draft by hand.

The first release uses `"release-as": "0.8.0"`. After the `0.8.0` release PR merges, remove `release-as` from the config, or each later release stays `0.8.0`. The changelog of `0.8.0` starts at upstream `v0.7.0` (`bootstrap-sha`), so it lists all fork commits.

## One-time setup

- In the repo settings, turn on "Allow GitHub Actions to create and approve pull requests" (Settings, Actions, General). Without it, the workflow cannot open the release PR.

## The tag rule

The ruleset "release tags: protect" covers `refs/tags/v*`. It lets anyone with write access (release-please too) make a new `v*` tag. It blocks a change or a deletion of a `v*` tag, with no bypass. Thus a published version always points at the same commit.

- Do not push a `v*` tag by hand. release-please makes the tag when the release PR merges.
- A wrong tag stays. To fix a bad release, make a new patch release. Do not move the tag.

## The installers

- The update feed is the fork's own GitHub Releases (`publish` in [`electron-builder.yml`](../electron-builder.yml), `owner: cnovelles`). A packaged fork app never reads upstream's releases.
- A tag that release-please makes with the default `GITHUB_TOKEN` does not start other workflows. Thus the tag does not start `release.yml`.
- The macOS job of `release.yml` needs a Developer ID certificate and notarization secrets. The fork does not have them yet. Until it does, build the Mac app locally and do not publish a Mac update feed.
- An auto-update needs `latest-mac.yml` and the ZIP in the release. A release without them gives an updater log line, and the app keeps working.

## Upstream syncs

These fork lines can conflict at each upstream sync. Keep the fork side:

- `version` in `package.json` and `package-lock.json`.
- `homepage` in `package.json` and `owner` in the `publish` section of `electron-builder.yml`.

The fork-only files (`release-please-config.json`, `.release-please-manifest.json`, `.github/workflows/release-please.yml`, `CHANGELOG.md` and this file) do not conflict, because upstream does not have them.
