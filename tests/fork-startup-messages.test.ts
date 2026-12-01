/**
 * Mobile fork, issue 22: OrbiTutor does not fetch the upstream startup
 * notices. The notices are about the upstream builds.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

test("the startup notices are off in the fork", () => {
	assert.equal(require("../electron/startup-messages.cjs").ENABLED, false);
});

test("main.cjs starts the notices only when the switch is on", () => {
	const main = fs.readFileSync(path.join(here, "..", "electron", "main.cjs"), "utf8");
	const calls = main.split("\n").filter((line) => line.includes("startMessages(firstWindow"));
	assert.equal(calls.length, 1);
	assert.match(calls[0]!, /^\s*if \(ENABLED\) messages = startMessages\(/);
});
