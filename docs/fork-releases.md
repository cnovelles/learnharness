# Fork versions and releases (OrbiTutor desktop)

This file is only in the mobile fork (OrbiTutor). Upstream LearnHarness does not have it. For the build pipeline and the release workflow, read [Desktop builds and releases](desktop-release.md). <!-- rebrand-keep -->

## The version scheme

- The fork has its own [semver](https://semver.org) line. It does not use the upstream numbers. The first fork version is `0.8.0`. The upstream base of `0.8.0` is LearnHarness `0.7.0`. <!-- rebrand-keep: upstream name -->
- The fork stays on `0.x` until the public launch. The launch release is `1.0.0`.
- Each release note names its upstream LearnHarness base, for example "Based on LearnHarness 0.7.0". <!-- rebrand-keep: upstream name -->
- The iPhone app (`cnovelles/orbitutor-mobile`) has its own version line. The two apps do not share a number. The pairing protocol number (`PROTOCOL` in the phone's `src/lib/pairing.ts`) decides which phone and Mac versions work together.
- The tag is `v<version>`, for example `v0.8.0`. The release workflow refuses a tag that is not equal to `v` + the `package.json` version.

How the next version comes from the commits (Conventional Commits):

| Commit                         | Before 1.0.0 | From 1.0.0 |
| ------------------------------ | ------------ | ---------- |
| `fix:`                         | patch        | patch      |
| `feat:`                        | minor        | minor      |
| `feat!:` or `BREAKING CHANGE:` | minor        | major      |

## How a release starts

1. Merge commits into `mobile/phone-access`.
2. The `Release PR` workflow ([`release-please.yml`](../.github/workflows/release-please.yml)) keeps one release PR open. The PR changes the version in `package.json` and `package-lock.json` and adds the new section to `CHANGELOG.md`.
3. Read the release PR. Add the OrbiTutor base line to the new CHANGELOG section if the PR does not have it.
4. Merge the release PR. release-please then makes the tag and a DRAFT GitHub release (`draft` and `force-tag-creation` in [`release-please-config.json`](../release-please-config.json)). Nothing is public yet.
5. Build and add the installers to the draft (see "The installers" below). Then publish the draft by hand.

The first release used `"release-as": "0.8.0"`. It is removed now, so the commits decide each later version (the next one is `0.9.0`, because the fork has `feat:` commits after `v0.8.0`). Add `release-as` again only to force one version, and remove it after that release. The changelog of `0.8.0` starts at upstream `v0.7.0` (`bootstrap-sha`), so it lists all fork commits.

## One-time setup

- In the repo settings, turn on "Allow GitHub Actions to create and approve pull requests" (Settings, Actions, General). Without it, the workflow cannot open the release PR. This is done (2026-11-30).

What a release cannot do by itself (checked 2026-11-30):

- Workflows get a read-only token by default. Only `release-please.yml` asks for write access, and its action is pinned to a commit SHA.
- A tag or a release that release-please makes starts no other workflow.
- The two "Notify website" workflows run only in the upstream repository (`if: github.repository == 'amosblomqvist/learnharness'`). A fork release cannot reach any website.
- The fork has no secrets. Thus no workflow can sign or notarize a Mac app. The Mac apps are signed on the maintainer's Mac.
- A workflow from an outside contributor's PR waits for the owner's approval and gets a read-only token. No workflow uses `pull_request_target`.

## The tag rule

The ruleset "release tags: protect" covers `refs/tags/v*`. It lets anyone with write access (release-please too) make a new `v*` tag. It blocks a change or a deletion of a `v*` tag, with no bypass. Thus a published version always points at the same commit.

- Do not push a `v*` tag by hand. release-please makes the tag when the release PR merges.
- A wrong tag stays. To fix a bad release, make a new patch release. Do not move the tag.

Known risk (accepted by the owner on 2026-11-30): `release.yml` (from upstream) starts on each `v*` tag that a person pushes, and it has no repository guard. Without secrets, its macOS job fails. Its Windows and Linux jobs can still upload unsigned installers to a GitHub release. Only accounts with write access can push a tag, and today that is only the owner. Upstream keeps the workflow, so the fork keeps the file unchanged and avoids sync conflicts. To close the risk, turn off `release.yml` in Settings, Actions (no file change). Close it before the fork adds collaborators or signing secrets.

## The installers

- The update feed is the fork's own GitHub Releases (`publish` in [`electron-builder.yml`](../electron-builder.yml), `owner: cnovelles`). A packaged fork app never reads upstream's releases.
- A tag that release-please makes with the default `GITHUB_TOKEN` does not start other workflows. Thus the tag does not start `release.yml`.
- The macOS job of `release.yml` needs a Developer ID certificate and notarization secrets on GitHub. The fork does not put them there. The Mac apps are signed and notarized on the maintainer's Mac (see "Build and sign the installers by hand").
- The app checks this feed at startup and every 24 hours, starting with 0.9.0. Version 0.8.0 and older fork builds never check, so install 0.9.0 by hand over them. After each upstream merge, `tests/automatic-updates.test.ts` must still show that the feed is the fork's own repo.
- An auto-update needs the `latest*.yml` feeds and the ZIP (Mac) in the release. A release without them gives an updater log line, and the app keeps working.

### Status of 0.8.0 (2026-12-03)

The 0.8.0 installers were signed, uploaded and published for a short time on 2026-12-03, then put back to a draft. The owner decision: no public desktop release before these steps are done.

1. Fix the security follow-ups below (items 1–7). Items 1 and 2 are fixed (PR #14), except the test of the real app.
2. Finish the rebrand (issue 22, phase G): choose the final repo names and rename the repos. Done on 2026-12-03: `cnovelles/orbitutor` and `cnovelles/orbitutor-mobile`.
3. Set `publish.owner` and `publish.repo` in `electron-builder.yml` to the final names. Done in phase G. A packaged app keeps the names of its build in `Resources/app-update.yml` and asks only that repo for updates.
4. Release 0.9.0 with the steps in "Build and sign the installers by hand".
5. In the phone repo, change the website download links and the version badge from 0.8.0 to 0.9.0. Run `node scripts/check-download-links.mjs` after the release is public, then merge and approve the deploy.

The phone repo `master` has the 0.8.0 download section (PR #36), and its links give 404 while 0.8.0 is a draft. Approve no website deploy until step 5 is done.

Keep the `v0.8.0` tag and the draft. The ruleset blocks a tag deletion, and a version that was never public is harmless. Do not publish the 0.8.0 draft again.

## Build and sign the installers by hand

Owner decisions (2026-12-02): the Developer ID certificate stays in the login keychain of the maintainer's Mac. It does not go to GitHub. The Windows installer ships unsigned, with a note on the website.

| Platform             | Files                                                      | Where it is built                                                | Signing                                               |
| -------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------- |
| macOS, Apple Silicon | `OrbiTutor-<v>-arm64.dmg`, `OrbiTutor-<v>-arm64-mac.zip`   | GitHub Actions `macos-26` (arm64), a manual run of `release.yml` | Signed, notarized and stapled on the maintainer's Mac |
| macOS, Intel         | `OrbiTutor-<v>-x64.dmg`, `OrbiTutor-<v>-x64-mac.zip`       | The maintainer's Intel Mac                                       | Signed, notarized and stapled there                   |
| Windows, x64         | `OrbiTutor-<v>-x64-setup.exe`                              | GitHub Actions `windows-2025`, the same run                      | Unsigned                                              |
| Linux, x64           | `OrbiTutor-<v>-x86_64.AppImage`, `OrbiTutor-<v>-amd64.deb` | GitHub Actions `ubuntu-24.04`, the same run                      | None                                                  |

Plus the blockmaps and the three feeds: `latest-mac.yml` (both Mac ZIPs in one file), `latest.yml` and `latest-linux.yml`. A release has 15 files: 6 installers, 1 Mac ZIP for each arch, 5 blockmaps (the AppImage has its blockmap inside the file) and 3 feeds. Version 0.8.0 was the first release made this way (2026-12-03). Each arch is built on its own arch, because Next traces the native modules of the build machine. The website links to these exact names (`docs/WEBSITE.md` in the phone repo).

### One-time setup on the Mac

1. Check that the keychain has the certificate: `security find-identity -v -p codesigning` must show one `Developer ID Application: … (52B7323R6Q)`.
2. Make an app-specific password for your Apple ID at account.apple.com, Sign-In and Security, App-Specific Passwords.
3. Make the notary profile. The command asks for the app-specific password. Type it there, and do not put it in a file or a chat:

   ```bash
   xcrun notarytool store-credentials OrbiTutorNotary --apple-id <your Apple ID> --team-id 52B7323R6Q
   ```

4. Check it: `xcrun notarytool history --keychain-profile OrbiTutorNotary`.

The package script `desktop:dist` is upstream's (its team id and profile name are upstream's). The fork does not use it for releases.

### Steps for each release

1. Merge the release PR. release-please makes the tag and the draft (see "How a release starts").
2. Start the manual run of `release.yml` on the tag. It is artifact-only: it never makes or changes a release.

   ```bash
   gh workflow run release.yml --repo cnovelles/orbitutor --ref v<version>
   ```

   If the `macos-26` job says "not acquired by Runner", GitHub had no arm64 Mac free. Re-run only that job.

3. Make a build folder outside your home folder, because Next writes the absolute build path into `server.js`. The script refuses a path with your user name.

   ```bash
   git worktree add --detach /Users/Shared/orbitutor-build/v<version> v<version>
   ```

4. In that folder, do steps 1–6 of the build pipeline in [Desktop builds and releases](desktop-release.md): `npm ci`, `npm run plugins:setup`, `npm run build`, the provider smoke test, `node scripts/build-server.mjs` and `node scripts/smoke-server.mjs --electron`.
5. Build, sign and notarize the Intel files: `node scripts/fork-mac-release.mjs x64`. Then move `dist/` to a folder for the x64 files, because the next step clears `dist/`.
6. Download the run's artifacts with `gh run download <run id> --repo cnovelles/orbitutor`. Sign and notarize the Apple Silicon files: `node scripts/fork-mac-release.mjs arm64 <path>/OrbiTutor-<v>-arm64-mac.zip`.
7. Merge the two Mac feeds: `node scripts/fork-mac-release.mjs feed <x64 dir> <arm64 dir> <out dir>`.
8. Check every file (see "Checks"). Then upload all of them to the draft: `gh release upload v<version> <files> --repo cnovelles/orbitutor`.
9. The owner publishes the draft. Then update the website links (phone repo, `docs/WEBSITE.md`, "Desktop downloads").

The script signs, notarizes and staples each app and each DMG. Stapling changes the DMG, so the script writes the new size, SHA-512 and blockmap of the DMG into `latest-mac.yml`. The updater ZIP does not change.

### Checks

- Mac apps and DMGs: `node scripts/fork-mac-release.mjs check <files>`. It needs team `52B7323R6Q`, a Developer ID signature with a secure timestamp, the hardened runtime (apps), `spctl` "Notarized Developer ID", a valid stapled ticket and the right arch (`lipo -archs`).
- Windows and Linux: the SHA-512 and the size of each file must equal its feed entry (`openssl dgst -sha512 -binary <file> | base64`).
- The payload: no `.env`, keys or real data, and no home folder path in `Resources/server/standalone/server.js`.
- The draft: `gh release view v<version> --repo cnovelles/orbitutor --json assets` lists every file, and each feed names only uploaded files. `scripts/verify-release.ts` expects upstream's 11 files (arm64 only), so it does not fit a fork release with the Intel files.

### Security follow-ups (owner: fix before 0.9.0)

Found during the 0.8.0 build (2026-12-03). The owner takes security seriously: fix both items in the next release, and check them in each later release. Each item changes the build, so each needs a new build, the packaged smoke tests and a test of the real app on a Mac (sandbox data, see `npm run desktop:sandbox`).

1. **The helper apps have weak entitlements.** `electron-builder.yml` sets `entitlements` (JIT and microphone) only for the main app. electron-builder signs every helper app (`OrbiTutor Helper*.app`, `chrome_crashpad_handler`) with its default template `app-builder-lib/templates/entitlements.mac.plist`. That template adds `com.apple.security.cs.disable-library-validation` and `com.apple.security.cs.allow-unsigned-executable-memory`. These weaken the hardened runtime: a helper can load a library that the team did not sign, and it can map unsigned executable memory. Upstream builds do the same.
   - Fix: add `build/entitlements.mac.inherit.plist` with only the entitlements that the helpers need (start with `com.apple.security.cs.allow-jit`), and set `mac.entitlementsInherit` to it. Test that the server, the native modules (canvas, resvg, PDF), the browser service, the demo helper and speech-to-text still work.
   - Check: `codesign -d --entitlements - "OrbiTutor.app/Contents/Frameworks/OrbiTutor Helper.app"` shows neither of the two keys. Add the check to `scripts/fork-mac-release.mjs check`.
   - **Fixed in 0.9.0** (PR #14). `build/entitlements.mac.inherit.plist` has only `com.apple.security.cs.allow-jit`, and `mac.entitlementsInherit` points to it. `scripts/fork-mac-release.mjs` signs the helpers with the same file. `check` refuses an app if the app, a helper app or `chrome_crashpad_handler` has one of the two keys. A local build (2026-12-03) shows only `allow-jit` on each helper, and the 0.8.0 app fails the check. The provider and image smoke tests pass. Still to do: test the real app on a Mac with sandbox data (speech-to-text, the browser service and the demo helper).
2. **Test files ship in the app.** The Next trace copies the repo's `tests/` folder (6.2 MB in 0.8.0) into `Resources/server/standalone/tests/`. It holds a self-signed test TLS key and certificate (`tests/fixtures/security-tls/`, name `research.invalid`) that only `tests/safe-fetch-connector.test.ts` reads. The key gives no access to anything, and it is public in the repo, but a shipped private key is a bad pattern, and it fails secret scans.
   - Fix: add `tests` to the build-only paths that `scripts/build-server.mjs` removes after the trace (step 2c, next to `plugins` and `dist`), or exclude `tests/**` in `outputFileTracingExcludes` in `next.config.ts`. Then run the server and packaged smoke tests.
   - Check: no `tests/` folder and no `*.pem` file under `Resources/server/standalone/`. Add the check to `scripts/fork-mac-release.mjs check` and to `build-server.mjs`.
   - **Fixed in 0.9.0** (PR #14). `scripts/build-server.mjs` removes `tests/` in step 2c. A new step 4 stops the build if the payload has a `tests/` folder or a `*.pem` file (`scripts/lib/payload-guard.mjs`). `scripts/fork-mac-release.mjs check` runs the same guard on `Resources/server/standalone/` of each app. A local build (2026-12-03) has a clean payload, and the 0.8.0 app fails the check.

Seen once during the local test (2026-12-03, Intel Mac, x64): `scripts/smoke-demo-runtime.mjs --browser` failed 5 of 5 runs at its last step with "browser-service did not exit after IPC disconnect". The demo part passed. The signed 0.8.0 app failed in the same way, so the fixes above do not cause it. Some hours later, the same scripts and the same two apps passed 24 of 24 runs, also under full CPU load. The cause is not known. If it occurs again, keep the Mac in that state and look at the helper process before the smoke script stops it.

#### Phone access hardening (low risk)

A review of phone access (`electron/phone-access.cjs`) on 2026-12-03 found no open hole. Phone access is off by default. It uses HTTPS with a pinned key, a 32-byte token for each device, a route allowlist and a per-launch secret to the loopback server. The items below are extra layers. They do not block a release. Fix them in a later release, each with a test in `tests/phone-access*.test.ts`.

3. **The gateway listens on all networks.** `start()` binds `0.0.0.0`, so a device on a public Wi-Fi network can reach `/phone/v1/pair` when phone access is on. It still needs the code or a token.
   - Fix: let the user choose the network (home LAN or Tailscale only), or bind only to the private and Tailscale interface addresses. Show a warning in the phone access window when the Mac is on a network that is not known.
4. **A device on the network can cancel a pairing.** Ten wrong codes from any address cancel the active code (`FAILED_PAIR_LIMIT`). This blocks pairing but gives no access.
   - Fix: count the failures for each remote address, and cancel the code only after failures from many addresses or a higher total.
5. **The QR code gives access for 5 minutes.** A person who sees the QR code (a photo, a screenshot or a screen share) can pair in that time. The "copy pairing" button puts the code on the clipboard, and Universal Clipboard can sync it to other Apple devices.
   - Fix: show a prompt on the Mac ("Allow <device name>?") before a new device gets its token. Clear the clipboard when the pairing ends.
6. **`safePath` does not decode the path first.** It refuses a literal `..` or `//`, but not `%2e%2e`. The chat store refuses such ids now (`src/store/chats.ts`, `chatFile`), so this is a missing second layer only.
   - Fix: decode the path once with `decodeURIComponent` (refuse it if the decode fails), then refuse `..`, `//`, `\` and control characters.
7. **Device tokens never expire.** A lost phone keeps access until the user removes it on the Mac.
   - Fix: show "last seen" in the device list, and expire a token that is not used for a set time (for example 90 days). The phone then asks the user to pair again.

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
