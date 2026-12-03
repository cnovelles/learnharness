/**
 * Mobile fork: the Mac release script (scripts/fork-mac-release.mjs). These
 * tests cover the parts that need no keychain and no Apple service: the
 * builder overrides, the file names, the build path guard and the merged
 * update feed.
 */
import assert from "node:assert/strict";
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
} = script;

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
