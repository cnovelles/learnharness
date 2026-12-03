/**
 * Files that must never ship in the server payload (.next/standalone, and
 * Resources/server/standalone in the packaged app). The Next trace copies
 * most of the repo, including tests/ with a test TLS key
 * (docs/fork-releases.md, security follow-up 2). scripts/build-server.mjs
 * removes tests/ and then refuses a payload that this guard flags.
 * scripts/fork-mac-release.mjs check runs the same guard on a packaged app.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** Standalone-root folders that must not exist. */
export const FORBIDDEN_ROOT_DIRS = ["tests"];

/** File names that must not exist anywhere in the payload. */
export const FORBIDDEN_FILE = /\.pem$/i;

/**
 * The relative paths in `standalone` that must not ship: a forbidden root
 * folder, and each forbidden file at any depth. The walk does not follow
 * symbolic links. An empty list means the payload is clean.
 */
export function findPayloadLeaks(standalone) {
	const leaks = [];
	for (const dir of FORBIDDEN_ROOT_DIRS) {
		if (fs.existsSync(path.join(standalone, dir))) leaks.push(`${dir}/`);
	}
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (FORBIDDEN_FILE.test(entry.name)) leaks.push(path.relative(standalone, full).split(path.sep).join("/"));
		}
	};
	walk(standalone);
	return leaks;
}
