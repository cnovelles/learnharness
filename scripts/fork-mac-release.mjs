#!/usr/bin/env node
// Mobile fork: build, sign and notarize the OrbiTutor Mac installers by hand
// (docs/fork-releases.md, "Build and sign the installers by hand").
//
// The fork has no signing secrets on GitHub. The Developer ID certificate
// stays in the login keychain of the maintainer's Mac, and notarytool reads
// its credentials from a keychain profile. Run each step in a checkout at the
// release tag:
//
//   node scripts/fork-mac-release.mjs x64
//       On an Intel Mac, after the server build (docs/desktop-release.md,
//       steps 1-6). electron-builder signs, notarizes and staples the app,
//       then makes the DMG and the updater ZIP.
//   node scripts/fork-mac-release.mjs arm64 <OrbiTutor-<v>-arm64-mac.zip>
//       The unsigned ZIP from a manual run of release.yml (macos-26, arm64).
//       This Mac signs, notarizes and staples the app, then electron-builder
//       makes the DMG and the ZIP from it (--prepackaged).
//   node scripts/fork-mac-release.mjs feed <x64 dir> <arm64 dir> <out dir>
//       One latest-mac.yml for both Macs. electron-updater picks the file
//       with "arm64" in its name on Apple Silicon and the other on Intel.
//   node scripts/fork-mac-release.mjs check <file.dmg or .app> ...
//       The signing checks of each file. For an .app, also the entitlements
//       of the app and its helpers, and the server payload.
//
// After x64 and arm64, the script also signs, notarizes and staples the DMG,
// then writes its new size, SHA-512 and blockmap into the update feed.
//
// Environment: ORBITUTOR_NOTARY_PROFILE (default "OrbiTutorNotary"),
// ORBITUTOR_TEAM_ID (default "52B7323R6Q"), DEVELOPER_DIR (default Xcode).
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findPayloadLeaks } from "./lib/payload-guard.mjs";

export const TEAM_ID = process.env.ORBITUTOR_TEAM_ID || "52B7323R6Q";
export const NOTARY_PROFILE =
  process.env.ORBITUTOR_NOTARY_PROFILE || "OrbiTutorNotary";
export const ARCHES = ["x64", "arm64"];

/**
 * electron-builder config overrides for one Mac arch. The DMG and the ZIP
 * names always carry the arch, so the Intel files are not the bare
 * "OrbiTutor-<v>.dmg" that electron-builder gives x64 by default.
 */
export function builderArgs(arch) {
  if (!ARCHES.includes(arch)) throw new Error(`unknown arch: ${arch}`);
  // Targets named on the command line replace the arm64-only target list of
  // electron-builder.yml and take the arch flag. (Dotted -c.mac.target.0.*
  // keys do not work: electron-builder reads them as an object, not a list.)
  return [
    "--mac",
    "dmg",
    "zip",
    `--${arch}`,
    "--publish",
    "never",
    "-c.dmg.artifactName=${productName}-${version}-${arch}.${ext}",
    "-c.mac.artifactName=${productName}-${version}-${arch}-mac.${ext}",
  ];
}

/** The release file names of one arch. */
export function artifactNames(version, arch) {
  return {
    dmg: `OrbiTutor-${version}-${arch}.dmg`,
    zip: `OrbiTutor-${version}-${arch}-mac.zip`,
  };
}

/**
 * Next.js writes the absolute build folder into the server payload
 * (server.js, required-server-files.json). A build under the home folder
 * would ship the maintainer's user name in a public file.
 */
export function assertNeutralBuildPath(
  dir,
  home = os.homedir(),
  user = os.userInfo().username
) {
  const resolved = path.resolve(dir);
  if (
    resolved === home ||
    resolved.startsWith(home + path.sep) ||
    resolved.includes(user)
  ) {
    throw new Error(
      `Build folder ${resolved} contains the user name or home folder. ` +
        "Build in a neutral folder, for example /Users/Shared/orbitutor-build/v<version>."
    );
  }
}

/** A tiny reader for the flat latest-mac.yml that electron-builder writes. */
export function parseFeed(text) {
  const feed = { files: [] };
  let file = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line) continue;
    let m = line.match(/^ {2}- url: (.+)$/);
    if (m) {
      file = { url: m[1] };
      feed.files.push(file);
      continue;
    }
    m = line.match(/^ {4}(\w+): (.+)$/);
    if (m && file) {
      file[m[1]] =
        m[1] === "size" || m[1] === "blockMapSize" ? Number(m[2]) : m[2];
      continue;
    }
    m = line.match(/^(\w+): (.*)$/);
    if (m && m[1] !== "files") {
      file = null;
      feed[m[1]] = m[2].replace(/^'(.*)'$/, "$1");
    }
  }
  return feed;
}

export function writeFeed(feed) {
  const lines = [`version: ${feed.version}`, "files:"];
  for (const f of feed.files) {
    lines.push(
      `  - url: ${f.url}`,
      `    sha512: ${f.sha512}`,
      `    size: ${f.size}`
    );
    if (f.blockMapSize != null)
      lines.push(`    blockMapSize: ${f.blockMapSize}`);
  }
  lines.push(
    `path: ${feed.path}`,
    `sha512: ${feed.sha512}`,
    `releaseDate: '${feed.releaseDate}'`
  );
  return lines.join("\n") + "\n";
}

/**
 * One feed for both Macs: the arm64 ZIP first (as upstream's arm64-only
 * feed), then the x64 ZIP, then the DMGs. The legacy path/sha512 fields name
 * the arm64 ZIP.
 */
export function mergeFeeds(x64, arm64) {
  if (x64.version !== arm64.version) {
    throw new Error(
      `feed versions differ: ${x64.version} and ${arm64.version}`
    );
  }
  const all = [...arm64.files, ...x64.files];
  const isArm = (f) => f.url.includes("arm64");
  for (const f of x64.files)
    if (isArm(f)) throw new Error(`x64 feed names an arm64 file: ${f.url}`);
  for (const f of arm64.files)
    if (!isArm(f))
      throw new Error(`arm64 feed names a non-arm64 file: ${f.url}`);
  const zips = all.filter((f) => f.url.endsWith(".zip"));
  const order = [
    ...zips.filter(isArm),
    ...zips.filter((f) => !isArm(f)),
    ...all.filter((f) => !f.url.endsWith(".zip")),
  ];
  if (zips.length !== 2)
    throw new Error(`expected 2 ZIPs, found ${zips.length}`);
  const first = order[0];
  return {
    version: x64.version,
    files: order,
    path: first.url,
    sha512: first.sha512,
    releaseDate: [x64.releaseDate, arm64.releaseDate].sort().at(-1),
  };
}

/**
 * Entitlements that weaken the hardened runtime (docs/fork-releases.md,
 * security follow-up 1). electron-builder's template gives them to every
 * helper when mac.entitlementsInherit is not set.
 */
export const WEAK_ENTITLEMENTS = [
  "com.apple.security.cs.disable-library-validation",
  "com.apple.security.cs.allow-unsigned-executable-memory",
];

/** The entitlement keys whose value is true, from the XML of a plist. */
export function entitlementKeys(xml) {
  return [...xml.matchAll(/<key>([^<]+)<\/key>\s*<true\s*\/>/g)].map(
    (m) => m[1]
  );
}

/** The weak entitlements in a plist XML. An empty list means none. */
export function weakEntitlements(xml) {
  const keys = entitlementKeys(xml);
  return WEAK_ENTITLEMENTS.filter((k) => keys.includes(k));
}

/**
 * The signed code in an app that carries entitlements: the app itself, each
 * helper app and nested .app in Contents/Frameworks, and the crashpad
 * handler of the Electron framework.
 */
export function signedCodeItems(app) {
  const frameworks = path.join(app, "Contents", "Frameworks");
  const helpers = fs.existsSync(frameworks)
    ? fs
        .readdirSync(frameworks)
        .filter((name) => name.endsWith(".app"))
        .map((name) => path.join(frameworks, name))
    : [];
  const crashpad = path.join(
    frameworks,
    "Electron Framework.framework",
    "Helpers",
    "chrome_crashpad_handler"
  );
  return [app, ...helpers, ...(fs.existsSync(crashpad) ? [crashpad] : [])];
}

/** Refuse an app if it, a helper or the crashpad handler has a weak entitlement. */
export function checkEntitlements(app) {
  const items = signedCodeItems(app);
  if (items.length < 2) throw new Error(`${app}: no helper apps found`);
  for (const item of items) {
    const xml = spawnText("codesign", [
      "-d",
      "--entitlements",
      "-",
      "--xml",
      item,
    ]);
    if (!xml.includes("<plist"))
      throw new Error(`${item}: no entitlements: ${xml.trim()}`);
    const weak = weakEntitlements(xml);
    if (weak.length)
      throw new Error(`${item}: weak entitlements: ${weak.join(", ")}`);
    console.log(
      `ok entitlements: ${path.relative(path.dirname(app), item)}: ${entitlementKeys(xml).join(", ")}`
    );
  }
}

/** Refuse an app whose server payload holds tests/ or a *.pem file. */
export function checkPayload(app) {
  const standalone = path.join(
    app,
    "Contents",
    "Resources",
    "server",
    "standalone"
  );
  if (!fs.existsSync(path.join(standalone, "server.js")))
    throw new Error(`${app}: no server payload at ${standalone}`);
  const leaks = findPayloadLeaks(standalone);
  if (leaks.length)
    throw new Error(
      `${app}: server payload has files that must not ship: ${leaks.join(", ")}`
    );
  console.log("ok payload: no tests/ and no *.pem in the server payload");
}

// ---------------------------------------------------------------------------
// Commands (they change files and call Apple; the tests cover the parts above)

function run(cmd, args, opts = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  return execFileSync(cmd, args, {
    stdio: opts.capture ? "pipe" : "inherit",
    encoding: "utf8",
    ...opts,
  });
}

function env() {
  return {
    ...process.env,
    DEVELOPER_DIR:
      process.env.DEVELOPER_DIR || "/Applications/Xcode.app/Contents/Developer",
    APPLE_KEYCHAIN_PROFILE: NOTARY_PROFILE,
    APPLE_TEAM_ID: TEAM_ID,
  };
}

/** The SHA-1 of the one Developer ID Application identity of the team. */
function identity() {
  const out = run("security", ["find-identity", "-v", "-p", "codesigning"], {
    capture: true,
  });
  const ids = out
    .split("\n")
    .filter(
      (l) =>
        l.includes("Developer ID Application:") && l.includes(`(${TEAM_ID})`)
    )
    .map((l) => l.trim().split(/\s+/)[1]);
  if (ids.length !== 1)
    throw new Error(
      `expected one Developer ID Application identity for ${TEAM_ID}, found ${ids.length}`
    );
  return ids[0];
}

function version(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
    .version;
}

function notarizeAndStaple(file) {
  run(
    "xcrun",
    [
      "notarytool",
      "submit",
      file,
      "--keychain-profile",
      NOTARY_PROFILE,
      "--wait",
    ],
    { env: env() }
  );
  run("xcrun", ["stapler", "staple", file], { env: env() });
  run("xcrun", ["stapler", "validate", file], { env: env() });
}

/** Sign, notarize and staple the DMG, then update its feed entry and blockmap. */
async function finishDmg(root, arch) {
  const v = version(root);
  const dist = path.join(root, "dist");
  const { dmg, zip } = artifactNames(v, arch);
  const dmgPath = path.join(dist, dmg);
  for (const f of [
    dmgPath,
    path.join(dist, zip),
    path.join(dist, "latest-mac.yml"),
  ]) {
    if (!fs.existsSync(f)) throw new Error(`missing ${f}`);
  }
  run("codesign", ["--force", "--timestamp", "--sign", identity(), dmgPath]);
  notarizeAndStaple(dmgPath);

  const require = createRequire(path.join(root, "package.json"));
  const {
    buildBlockMap,
  } = require("app-builder-lib/out/targets/blockmap/blockmap.js");
  const info = await buildBlockMap(dmgPath, "gzip", `${dmgPath}.blockmap`);
  const feedPath = path.join(dist, "latest-mac.yml");
  const feed = parseFeed(fs.readFileSync(feedPath, "utf8"));
  const entry = feed.files.find((f) => f.url === dmg);
  if (entry) {
    Object.assign(entry, { sha512: info.sha512, size: info.size });
    fs.writeFileSync(feedPath, writeFeed(feed));
  }
  check(
    [
      dmgPath,
      path.join(
        dist,
        `mac${arch === "arm64" ? "-arm64" : ""}`,
        "OrbiTutor.app"
      ),
    ].filter(fs.existsSync),
    arch
  );
}

function check(files, arch) {
  for (const file of files) {
    console.log(`\n== ${file}`);
    const out = spawnText("codesign", ["-dv", "--verbose=4", file]);
    if (!out.includes(`TeamIdentifier=${TEAM_ID}`))
      throw new Error(`${file}: not signed by team ${TEAM_ID}`);
    if (!out.includes("Authority=Developer ID Application"))
      throw new Error(`${file}: not a Developer ID signature`);
    if (!out.includes("Timestamp="))
      throw new Error(`${file}: no secure timestamp`);
    if (file.endsWith(".app")) {
      if (!/flags=0x10000\(runtime\)/.test(out))
        throw new Error(`${file}: no hardened runtime`);
      checkEntitlements(file);
      checkPayload(file);
      run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", file]);
      const gate = spawnText("spctl", ["-a", "-vv", "-t", "exec", file]);
      if (!/accepted[\s\S]*source=Notarized Developer ID/.test(gate))
        throw new Error(`${file}: Gatekeeper: ${gate}`);
      const archs = run(
        "lipo",
        ["-archs", path.join(file, "Contents", "MacOS", "OrbiTutor")],
        { capture: true }
      ).trim();
      const want = arch === "arm64" ? "arm64" : "x86_64";
      if (arch && archs !== want)
        throw new Error(`${file}: binary is ${archs}, expected ${want}`);
    } else {
      const gate = spawnText("spctl", [
        "-a",
        "-vv",
        "-t",
        "open",
        "--context",
        "context:primary-signature",
        file,
      ]);
      if (!/accepted[\s\S]*source=Notarized Developer ID/.test(gate))
        throw new Error(`${file}: Gatekeeper: ${gate}`);
    }
    run("xcrun", ["stapler", "validate", file], { env: env() });
    console.log(`ok: ${path.basename(file)}`);
  }
}

/** stdout and stderr of a command as one text (codesign and spctl print to stderr). */
function spawnText(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8" });
  return `${res.stdout || ""}${res.stderr || ""}`;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const root = process.cwd();
  if (cmd === "x64") {
    assertNeutralBuildPath(root);
    if (os.arch() !== "x64")
      throw new Error("build the x64 app on an Intel Mac");
    run(
      "npx",
      ["electron-builder", ...builderArgs("x64"), "-c.forceCodeSigning=true"],
      { env: env() }
    );
    await finishDmg(root, "x64");
  } else if (cmd === "arm64") {
    const zip = rest[0];
    if (!zip || !fs.existsSync(zip))
      throw new Error("give the unsigned arm64 ZIP from the release.yml run");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "orbitutor-arm64-"));
    run("ditto", ["-x", "-k", zip, work]);
    const app = path.join(work, "OrbiTutor.app");
    const archs = run(
      "lipo",
      ["-archs", path.join(app, "Contents", "MacOS", "OrbiTutor")],
      { capture: true }
    ).trim();
    if (archs !== "arm64")
      throw new Error(`the CI app is ${archs}, expected arm64`);
    await signLikeElectronBuilder(root, app);
    const appZip = path.join(work, "OrbiTutor-notarize.zip");
    run("ditto", ["-c", "-k", "--keepParent", app, appZip]);
    notarizeApp(app, appZip);
    fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
    run(
      "npx",
      ["electron-builder", ...builderArgs("arm64"), "--prepackaged", app],
      { env: env() }
    );
    check([app], "arm64");
    await finishDmg(root, "arm64");
  } else if (cmd === "feed") {
    const [x64Dir, armDir, outDir] = rest;
    const read = (d) =>
      parseFeed(fs.readFileSync(path.join(d, "latest-mac.yml"), "utf8"));
    const merged = mergeFeeds(read(x64Dir), read(armDir));
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "latest-mac.yml"), writeFeed(merged));
    console.log(writeFeed(merged));
  } else if (cmd === "check") {
    check(rest, null);
  } else {
    console.error(
      "usage: fork-mac-release.mjs x64 | arm64 <zip> | feed <x64 dir> <arm64 dir> <out dir> | check <files>"
    );
    process.exit(2);
  }
}

/** The entitlement files of electron-builder.yml (mac.entitlements, mac.entitlementsInherit). */
export const MAIN_ENTITLEMENTS = "build/entitlements.mac.plist";
export const INHERIT_ENTITLEMENTS = "build/entitlements.mac.inherit.plist";

/**
 * Sign a prepackaged app with the same options that electron-builder 26
 * (app-builder-lib/out/mac/MacTargetHelper.js) uses for the x64 build, so the
 * two Mac apps match: build/entitlements.mac.plist for the app itself,
 * build/entitlements.mac.inherit.plist (mac.entitlementsInherit) for every
 * helper and framework, the hardened runtime, and the same skip list.
 * @electron/osx-sign is loaded from app-builder-lib, so it is the copy that
 * electron-builder uses.
 */
export function signOptions(root, app, id, electronVersion) {
  const main = path.join(root, MAIN_ENTITLEMENTS);
  const inherit = path.join(root, INHERIT_ENTITLEMENTS);
  for (const file of [main, inherit])
    if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
  return {
    identityValidation: false,
    identity: id,
    type: "distribution",
    platform: "darwin",
    version: electronVersion,
    app,
    ignore: (file) =>
      file.endsWith(".kext") ||
      file.startsWith("/Contents/PlugIns", app.length) ||
      file.includes("/node_modules/puppeteer/.local-chromium") ||
      file.includes("/node_modules/playwright-firefox/.local-browsers") ||
      file.includes("/node_modules/playwright/.local-browsers"),
    optionsForFile: (file) => ({
      entitlements: file === app ? main : inherit,
      hardenedRuntime: true,
      additionalArguments: [],
    }),
  };
}

function require_resolve(root, request) {
  return createRequire(path.join(root, "package.json")).resolve(request);
}

async function signLikeElectronBuilder(root, app) {
  const builderRequire = createRequire(
    require_resolve(root, "app-builder-lib/package.json")
  );
  const { signAsync } = builderRequire("@electron/osx-sign");
  const electronVersion = JSON.parse(
    fs.readFileSync(require_resolve(root, "electron/package.json"), "utf8")
  ).version;
  await signAsync(signOptions(root, app, identity(), electronVersion));
}

/** notarytool cannot take an .app: submit a ZIP of it, then staple the app. */
function notarizeApp(app, zip) {
  run(
    "xcrun",
    [
      "notarytool",
      "submit",
      zip,
      "--keychain-profile",
      NOTARY_PROFILE,
      "--wait",
    ],
    { env: env() }
  );
  run("xcrun", ["stapler", "staple", app], { env: env() });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
