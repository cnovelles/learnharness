/**
 * Mobile fork: the Mac release script (scripts/fork-mac-release.mjs). These
 * tests cover the parts that need no keychain and no Apple service: the
 * builder overrides, the file names, the build path guard, the merged
 * update feed, the helper entitlements and the server payload guard.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

// A plain ESM script without type declarations.
const script: any = await import("../scripts/fork-mac-release.mjs");
const {
  builderArgs,
  artifactNames,
  assertNeutralBuildPath,
  parseFeed,
  writeFeed,
  mergeFeeds,
  WEAK_ENTITLEMENTS,
  MAIN_ENTITLEMENTS,
  INHERIT_ENTITLEMENTS,
  entitlementKeys,
  weakEntitlements,
  signedCodeItems,
  checkPayload,
  signOptions,
} = script;
const guard: any = await import("../scripts/lib/payload-guard.mjs");

const ROOT = path.resolve(import.meta.dirname, "..");

/** The XML that `codesign -d --entitlements - --xml` prints for the 0.8.0 helpers. */
const templateXml =
  '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/><key>com.apple.security.cs.disable-library-validation</key><true/></dict></plist>';

function tempDir(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-mac-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function touch(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "fixture");
}

const x64Feed = `version: 0.8.0
files:
  - url: OrbiTutor-0.8.0-x64-mac.zip
    sha512: aaa
    size: 100
  - url: OrbiTutor-0.8.0-x64.dmg
    sha512: bbb
    size: 200
path: OrbiTutor-0.8.0-x64-mac.zip
sha512: aaa
releaseDate: '2026-12-03T01:00:00.000Z'
`;

const armFeed = `version: 0.8.0
files:
  - url: OrbiTutor-0.8.0-arm64-mac.zip
    sha512: ccc
    size: 300
  - url: OrbiTutor-0.8.0-arm64.dmg
    sha512: ddd
    size: 400
path: OrbiTutor-0.8.0-arm64-mac.zip
sha512: ccc
releaseDate: '2026-12-03T02:00:00.000Z'
`;

test("each arch builds only its own DMG and ZIP, with the arch in both names", () => {
  for (const arch of ["x64", "arm64"]) {
    const args: string[] = builderArgs(arch);
    assert.deepEqual(args.slice(0, 4), ["--mac", "dmg", "zip", `--${arch}`]);
    assert.equal(args.filter((a) => a.startsWith("-c.mac.target")).length, 0);
    assert.ok(
      args.includes(
        "-c.dmg.artifactName=${productName}-${version}-${arch}.${ext}"
      )
    );
    assert.ok(
      args.includes(
        "-c.mac.artifactName=${productName}-${version}-${arch}-mac.${ext}"
      )
    );
    assert.deepEqual(
      args.slice(args.indexOf("--publish"), args.indexOf("--publish") + 2),
      ["--publish", "never"]
    );
  }
  assert.throws(() => builderArgs("universal"), /unknown arch/);
});

test("the file names match the website links", () => {
  assert.deepEqual(artifactNames("0.8.0", "x64"), {
    dmg: "OrbiTutor-0.8.0-x64.dmg",
    zip: "OrbiTutor-0.8.0-x64-mac.zip",
  });
  assert.deepEqual(artifactNames("0.8.0", "arm64"), {
    dmg: "OrbiTutor-0.8.0-arm64.dmg",
    zip: "OrbiTutor-0.8.0-arm64-mac.zip",
  });
});

test("a build under the home folder or with the user name is refused", () => {
  const home = "/Users/someone";
  assert.throws(
    () => assertNeutralBuildPath("/Users/someone/dev/app", home, "someone"),
    /user name/
  );
  assert.throws(
    () => assertNeutralBuildPath("/tmp/someone-build", home, "someone"),
    /user name/
  );
  assert.doesNotThrow(() =>
    assertNeutralBuildPath(
      "/Users/Shared/orbitutor-build/v0.8.0",
      home,
      "someone"
    )
  );
});

test("a feed survives a parse and write unchanged", () => {
  assert.equal(writeFeed(parseFeed(x64Feed)), x64Feed);
  const feed = parseFeed(armFeed);
  assert.equal(feed.files[1].size, 400);
  assert.equal(feed.releaseDate, "2026-12-03T02:00:00.000Z");
});

test("the merged feed lists both ZIPs, arm64 first, then the DMGs", () => {
  const merged = mergeFeeds(parseFeed(x64Feed), parseFeed(armFeed));
  assert.deepEqual(
    merged.files.map((f: { url: string }) => f.url),
    [
      "OrbiTutor-0.8.0-arm64-mac.zip",
      "OrbiTutor-0.8.0-x64-mac.zip",
      "OrbiTutor-0.8.0-arm64.dmg",
      "OrbiTutor-0.8.0-x64.dmg",
    ]
  );
  assert.equal(merged.path, "OrbiTutor-0.8.0-arm64-mac.zip");
  assert.equal(merged.sha512, "ccc");
  assert.equal(merged.releaseDate, "2026-12-03T02:00:00.000Z");
});

test("the merge refuses feeds that do not fit together", () => {
  const arm = parseFeed(armFeed);
  assert.throws(
    () => mergeFeeds(parseFeed(x64Feed), { ...arm, version: "0.8.1" }),
    /versions differ/
  );
  assert.throws(() => mergeFeeds(arm, arm), /x64 feed names an arm64 file/);
  assert.throws(
    () => mergeFeeds(parseFeed(x64Feed), parseFeed(x64Feed)),
    /non-arm64/
  );
});

test("the 0.8.0 helper entitlements are found as weak", () => {
  assert.deepEqual(entitlementKeys(templateXml), [
    "com.apple.security.cs.allow-jit",
    "com.apple.security.cs.allow-unsigned-executable-memory",
    "com.apple.security.cs.disable-library-validation",
  ]);
  assert.deepEqual(weakEntitlements(templateXml), WEAK_ENTITLEMENTS);
  // A key set to false gives no right, so it is not weak.
  assert.deepEqual(
    weakEntitlements(
      "<plist><dict><key>com.apple.security.cs.disable-library-validation</key><false/></dict></plist>"
    ),
    []
  );
});

test("the helper entitlements file has only allow-jit, and electron-builder.yml uses it", () => {
  const inherit = fs.readFileSync(path.join(ROOT, INHERIT_ENTITLEMENTS), "utf8");
  assert.deepEqual(entitlementKeys(inherit), ["com.apple.security.cs.allow-jit"]);
  const main = fs.readFileSync(path.join(ROOT, MAIN_ENTITLEMENTS), "utf8");
  assert.deepEqual(weakEntitlements(main), []);
  const yml = fs.readFileSync(path.join(ROOT, "electron-builder.yml"), "utf8");
  assert.match(yml, new RegExp(`^  entitlements: ${MAIN_ENTITLEMENTS}$`, "m"));
  assert.match(
    yml,
    new RegExp(`^  entitlementsInherit: ${INHERIT_ENTITLEMENTS}$`, "m")
  );
});

test("the arm64 signing uses the main file for the app and the inherit file for the rest", () => {
  const app = "/work/OrbiTutor.app";
  const opts = signOptions(ROOT, app, "IDENTITY", "44.0.0");
  const helper = `${app}/Contents/Frameworks/OrbiTutor Helper (Renderer).app`;
  assert.equal(
    opts.optionsForFile(app).entitlements,
    path.join(ROOT, MAIN_ENTITLEMENTS)
  );
  assert.equal(
    opts.optionsForFile(helper).entitlements,
    path.join(ROOT, INHERIT_ENTITLEMENTS)
  );
  assert.equal(opts.optionsForFile(helper).hardenedRuntime, true);
  assert.doesNotMatch(
    opts.optionsForFile(helper).entitlements,
    /app-builder-lib/
  );
});

test("the entitlement check covers the app, each helper and the crashpad handler", (t) => {
  const app = path.join(tempDir(t), "OrbiTutor.app");
  const fw = path.join(app, "Contents", "Frameworks");
  for (const helper of ["OrbiTutor Helper.app", "OrbiTutor Helper (GPU).app"])
    fs.mkdirSync(path.join(fw, helper), { recursive: true });
  const crashpad = path.join(
    fw,
    "Electron Framework.framework",
    "Helpers",
    "chrome_crashpad_handler"
  );
  touch(crashpad);
  assert.deepEqual(signedCodeItems(app).sort(), [
    app,
    path.join(fw, "OrbiTutor Helper (GPU).app"),
    path.join(fw, "OrbiTutor Helper.app"),
    crashpad,
  ].sort());
});

test("the payload guard flags a root tests folder and a .pem file at any depth", (t) => {
  const dir = tempDir(t);
  touch(path.join(dir, "server.js"));
  touch(path.join(dir, "plugin-authoring", "plugins", "flashcards", "tests", "a.test.mjs"));
  assert.deepEqual(guard.findPayloadLeaks(dir), []);
  touch(path.join(dir, "tests", "fixtures", "security-tls", "key.pem"));
  touch(path.join(dir, "node_modules", "some-dep", "CERT.PEM"));
  assert.deepEqual(guard.findPayloadLeaks(dir).sort(), [
    "node_modules/some-dep/CERT.PEM",
    "tests/",
    "tests/fixtures/security-tls/key.pem",
  ]);
});

test("the payload check refuses an app with leaks and accepts a clean one", (t) => {
  const app = path.join(tempDir(t), "OrbiTutor.app");
  const standalone = path.join(app, "Contents", "Resources", "server", "standalone");
  assert.throws(() => checkPayload(app), /no server payload/);
  touch(path.join(standalone, "server.js"));
  assert.doesNotThrow(() => checkPayload(app));
  touch(path.join(standalone, "tests", "fixtures", "security-tls", "key.pem"));
  assert.throws(() => checkPayload(app), /tests\/, tests\/fixtures\/security-tls\/key\.pem/);
});
