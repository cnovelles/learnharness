/**
 * Mobile fork, issue 22 phase E: scripts/rebrand.mjs renames LearnHarness to
 * OrbiTutor. The tests run the script on a temp git repo only.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadAllow, parseAllow, parseArgs, rebrand, renameLine, renamePath, renameText } from "../scripts/rebrand.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "rebrand.mjs");
const allow = loadAllow(path.join(here, "..", "scripts", "rebrand.allow.json"));

let root = "";
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const write = (rel: string, text: string | Buffer) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
};
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], { encoding: "utf8" });

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rebrand-"));
	git("init", "-q");
	git("config", "user.email", "test@example.invalid");
	git("config", "user.name", "test");
	git("config", "commit.gpgsign", "false");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function seed() {
	write("electron/main.cjs", 'const PRODUCT_NAME = "LearnHarness";\nconst HEADER = "x-learnharness-desktop";\n');
	write("src/env.ts", "export const KEY = process.env.LEARNHARNESS_HOME ?? LEARN_HARNESS;\n");
	write("README.md", "# LearnHarness\r\nA fork of [LearnHarness](https://github.com/amosblomqvist/learnharness/releases).\r\nSee learnharness.ai.\r\n");
	write("LICENSE", "LearnHarness license text\n");
	write("plugins/x/LICENSE.md", "LearnHarness plugin license\n");
	write("NOTICE", "Copyright (c) 2025 the LearnHarness authors\n");
	write("electron/user-data-migration.cjs", 'const OLD = "LearnHarness";\n');
	write("src/keep.ts", 'const old = "LearnHarness"; // rebrand-keep\n');
	write("skills/learnharness/SKILL.md", "name: learnharness\n");
	write("skills/learnharness/references/data.md", "LearnHarness data\n");
	write("build/icon.bin", Buffer.from([0, 1, 2, ...Buffer.from("LearnHarness")]));
	git("add", "-A");
	git("commit", "-q", "-m", "seed");
}

it("maps every form in the name table", () => {
	const line = "LEARNHARNESS LearnHarness Learnharness learnharness LEARN_HARNESS learn_harness Learn-Harness learn-harness Learn Harness";
	assert.equal(renameLine(line, allow), "ORBITUTOR OrbiTutor OrbiTutor orbitutor ORBITUTOR orbitutor OrbiTutor orbitutor OrbiTutor");
	assert.equal(renamePath("skills/learnharness-plugins/README.md"), "skills/orbitutor-plugins/README.md");
	assert.equal(renameLine("Build a LearnHarness plugin. A LearnHarness checkout. Use it via LearnHarness, data LearnHarness.", allow), "Build an OrbiTutor plugin. An OrbiTutor checkout. Use it via OrbiTutor, data OrbiTutor.");
});

it("keeps protected spans, copyright lines and marked lines", () => {
	assert.equal(
		renameLine("LearnHarness: see https://github.com/amosblomqvist/learnharness-web and learnharness.ai", allow),
		"OrbiTutor: see https://github.com/amosblomqvist/learnharness-web and learnharness.ai",
	);
	assert.equal(renameLine("Drawing pad from hrdkj/learnharness", allow), "Drawing pad from hrdkj/learnharness");
	// The same names in a regex literal, with escaped "/" and ".".
	const regex = String.raw`assert.match(job.if, /github\.repository == 'amosblomqvist\/learnharness'/); // learnharness\.ai`;
	assert.equal(renameLine(regex, allow), regex);
	assert.equal(renameLine("Copyright 2025 LearnHarness", allow), "Copyright 2025 LearnHarness");
	assert.equal(renameLine("© LearnHarness", allow), "© LearnHarness");
	assert.equal(renameLine('"LearnHarness" // rebrand-keep', allow), '"LearnHarness" // rebrand-keep');
	// The same line twice gives the same result (no regex state carries over).
	assert.equal(renameLine("learnharness", allow), "orbitutor");
	assert.equal(renameLine("learnharness", allow), "orbitutor");
});

it("keeps the names that are stored or that name a real repo", () => {
	// auth.json stores the custom provider link under this key.
	const binding = 'export const CUSTOM_AUTH_BINDING = "__learnharness_custom_provider_binding";';
	assert.equal(renameLine(binding, allow), binding);
	// Saved ChatGPT chats replay their tool calls with this namespace. The description changes.
	assert.equal(
		renameLine('out.tools = [{ type: "namespace", name: "learnharness", description: "LearnHarness local learning tools" }];', allow),
		'out.tools = [{ type: "namespace", name: "learnharness", description: "OrbiTutor local learning tools" }];',
	);
	assert.equal(renameLine('const call = { name: "again", namespace: "learnharness" };', allow), 'const call = { name: "again", namespace: "learnharness" };');
	// The fork and phone repos keep their names until phase G: the release gate, the update feed and the links.
	assert.equal(renameLine("    if: github.repository == 'cnovelles/learnharness'", allow), "    if: github.repository == 'cnovelles/learnharness'");
	assert.equal(renameLine("    repo: learnharness", allow), "    repo: learnharness");
	assert.equal(renameLine('assert.equal(config.publish[0].repo, "learnharness");', allow), 'assert.equal(config.publish[0].repo, "learnharness");');
	assert.equal(renameLine('assert.equal(call.namespace, "learnharness");', allow), 'assert.equal(call.namespace, "learnharness");');
	assert.equal(renameLine('item.namespace === "learnharness"', allow), 'item.namespace === "learnharness"');
	assert.equal(renameLine("    repo: learnharness-web", allow), "    repo: orbitutor-web");
	assert.equal(
		renameLine("LearnHarness: see learnharness-mobile docs/PRD.md and https://github.com/cnovelles/learnharness-mobile", allow),
		"OrbiTutor: see learnharness-mobile docs/PRD.md and https://github.com/cnovelles/learnharness-mobile",
	);
});

it("keeps CRLF line ends", () => {
	assert.equal(renameText("LearnHarness\r\nlearnharness\r\n", allow), "OrbiTutor\r\norbitutor\r\n");
});

it("renames the files and paths, and skips the allowlist and binary files", () => {
	seed();
	const icon = fs.readFileSync(path.join(root, "build/icon.bin"));
	const out = run();
	assert.equal(out.status, 0, out.stderr);
	assert.match(out.stdout, /5 files changed \(7 lines\), 2 paths renamed/);
	assert.equal(read("electron/main.cjs"), 'const PRODUCT_NAME = "OrbiTutor";\nconst HEADER = "x-orbitutor-desktop";\n');
	assert.equal(read("src/env.ts"), "export const KEY = process.env.ORBITUTOR_HOME ?? ORBITUTOR;\n");
	assert.equal(read("README.md"), "# OrbiTutor\r\nA fork of [OrbiTutor](https://github.com/amosblomqvist/learnharness/releases).\r\nSee learnharness.ai.\r\n");
	assert.equal(read("LICENSE"), "LearnHarness license text\n");
	assert.equal(read("plugins/x/LICENSE.md"), "LearnHarness plugin license\n");
	assert.equal(read("NOTICE"), "Copyright (c) 2025 the LearnHarness authors\n");
	assert.equal(read("electron/user-data-migration.cjs"), 'const OLD = "LearnHarness";\n');
	assert.equal(read("src/keep.ts"), 'const old = "LearnHarness"; // rebrand-keep\n');
	assert.deepEqual(fs.readFileSync(path.join(root, "build/icon.bin")), icon);
	assert.equal(read("skills/orbitutor/SKILL.md"), "name: orbitutor\n");
	assert.equal(read("skills/orbitutor/references/data.md"), "OrbiTutor data\n");
	assert.equal(fs.existsSync(path.join(root, "skills/learnharness")), false, "the empty old folder is removed");
	// git sees the moves as renames.
	assert.match(git("status", "--short"), /^R. skills\/learnharness\/SKILL\.md -> skills\/orbitutor\/SKILL\.md$/m);
});

it("changes nothing on a second run, and --check is then clean", () => {
	seed();
	assert.equal(run().status, 0);
	git("add", "-A");
	git("commit", "-q", "-m", "rename");
	const second = run();
	assert.equal(second.status, 0);
	assert.match(second.stdout, /0 files changed \(0 lines\), 0 paths renamed/);
	assert.equal(git("status", "--short"), "");
	const check = run("--check");
	assert.equal(check.status, 0);
	assert.match(check.stdout, /check: 0 old-name strings/);
});

it("--check lists each old-name string and path, exits 1 and writes nothing", () => {
	seed();
	const out = run("--check");
	assert.equal(out.status, 1);
	assert.match(out.stdout, /^electron\/main\.cjs:1: const PRODUCT_NAME = "LearnHarness";$/m);
	assert.match(out.stdout, /^skills\/learnharness\/SKILL\.md: the path must be skills\/orbitutor\/SKILL\.md$/m);
	assert.match(out.stdout, /check: 9 old-name strings outside the allowlist/);
	assert.equal(git("status", "--short"), "");
});

it("--dry-run reports the counts and writes nothing", () => {
	seed();
	const out = run("--dry-run");
	assert.equal(out.status, 0);
	assert.match(out.stdout, /^dry run: 5 files changed \(7 lines\), 2 paths renamed$/m);
	assert.equal(git("status", "--short"), "");
});

it("refuses bad options with exit 2", () => {
	assert.throws(() => parseArgs(["--root"]), /--root needs a value/);
	assert.throws(() => parseArgs(["--check", "--dry-run"]), /not both/);
	assert.throws(() => parseArgs(["--force"]), /Unknown option/);
	const out = spawnSync(process.execPath, [SCRIPT, "--nope"], { encoding: "utf8" });
	assert.equal(out.status, 2);
	assert.match(out.stderr, /rebrand: Unknown option: --nope/);
});

it("the allowlist globs match the intended paths only", () => {
	const a = parseAllow({ paths: ["LICENSE", "**/LICENSE.*"], keepLine: [], protect: [] });
	const hit = (p: string) => a.paths.some((re: RegExp) => re.test(p));
	assert.equal(hit("LICENSE"), true);
	assert.equal(hit("plugins/x/LICENSE.md"), true);
	assert.equal(hit("LICENSE.md"), true);
	assert.equal(hit("docs/LICENSES.md"), false);
	assert.equal(hit("src/LICENSE"), false);
});

