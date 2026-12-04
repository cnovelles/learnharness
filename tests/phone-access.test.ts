import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { PinMismatchError, pinnedFetch } from "./helpers/pinned-fetch.ts";
import { pairAndPoll } from "./helpers/phone-pair.ts";

const require = createRequire(import.meta.url);
const { createPhoneAccessStore, createPhoneGateway, connectionAllowed, trustableNetwork, phoneRouteAllowed, phoneWriteFor, checkFolderAction, reachableAddresses, hashToken, PAIRING_TTL_MS, PAIR_CONFIRM_MS, PAIR_POLL_MS, TOKEN_IDLE_EXPIRY_MS, PROTOCOL, MAX_FOLDERS, MAX_FOLDER_TEXT } = require("../electron/phone-access.cjs");
const { createCertificate, loadOrCreateCertificate, spkiPin, checkPair } = require("../electron/phone-access-tls.cjs");


const SECRET = "s".repeat(64);

function tempFile() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-phone-"));
	return path.join(dir, "phone-access.json");
}

// ─── Unit: route allowlist ───────────────────────────────────────────────

test("allowlist passes the phone's chat, stream, event and read routes", () => {
	for (const [method, p] of [
		["POST", "/api/chat"],
		["GET", "/api/chats"],
		["POST", "/api/chats"],
		["GET", "/api/chats/chat_abc"],
		["PUT", "/api/chats/chat_abc"],
		["GET", "/api/chats/chat_abc/stream"],
		["POST", "/api/chats/chat_abc/dismiss"],
		["POST", "/api/chats/chat_abc/steer"],
		["PUT", "/api/chats/chat_abc/settings"],
		["POST", "/api/chats/chat_abc/artifact-ui"],
		["GET", `/api/chats/chat_abc/images/${"ab12".repeat(16)}`],
		["GET", "/api/events"],
		["GET", "/api/models"],
		["GET", "/api/settings"],
		["GET", "/api/graph"],
		["GET", "/api/graph/status"],
		["GET", "/api/stt/token"],
		["GET", "/api/graph/sources"],
		["POST", "/api/graph/sources"],
	]) assert.equal(phoneRouteAllowed(method, p), true, `${method} ${p}`);
});

test("allowlist refuses credentials, providers, prompts, settings writes, deletes and traversal", () => {
	for (const [method, p] of [
		["GET", "/api/keys"],
		["PUT", "/api/keys/ANTHROPIC_API_KEY"],
		["GET", "/api/subscriptions"],
		["POST", "/api/subscriptions/browser"],
		["POST", "/api/custom-provider"],
		["GET", "/api/claude-code"],
		["PUT", "/api/settings"],
		["PATCH", "/api/settings/agent"],
		["GET", "/api/settings/prompts"],
		["DELETE", "/api/chats/chat_abc"],
		["PATCH", "/api/chats/chat_abc"],
		["POST", "/api/stt/token"],
		["GET", "/api/chats/chat_abc/settings"],
		["GET", "/api/chats/chat_abc/artifact-ui"],
		// Issue 19: only GET of a 64-hex snapshot id (the route's own check).
		["POST", `/api/chats/chat_abc/images/${"ab12".repeat(16)}`],
		["DELETE", `/api/chats/chat_abc/images/${"ab12".repeat(16)}`],
		["GET", "/api/chats/chat_abc/images"],
		["GET", "/api/chats/chat_abc/images/"],
		["GET", "/api/chats/chat_abc/images/not-a-snapshot"],
		["GET", `/api/chats/chat_abc/images/${"AB12".repeat(16)}`],
		["GET", `/api/chats/chat_abc/images/${"ab12".repeat(16)}/x`],
		["GET", `/api/chats/chat_abc/images/../../keys`],
		["POST", "/api/graph/import"],
		["DELETE", "/api/graph/nodes/n1"],
		["PUT", "/api/graph/positions"],
		["DELETE", "/api/graph/sources"],
		["PUT", "/api/graph/sources"],
		["POST", "/api/graph/sources/../import"],
		["GET", "/api/chats/../keys"],
		["GET", "/api/chats//stream"],
		["GET", "/"],
		["GET", "/chat/new"],
	]) assert.equal(phoneRouteAllowed(method, p), false, `${method} ${p}`);
});

test("allowlist decodes the path once before the traversal check", () => {
	for (const [method, p] of [
		["GET", "/api/chats/%2e%2e%2fkeys"],
		["GET", "/api/chats/%2E%2E%2Fkeys"],
		["GET", "/api/chats/.%2e%2fkeys"],
		["GET", "/api/chats/%2fkeys"],
		["GET", "/api/chats/a%5ckeys"],
		["GET", "/api/chats/a\\keys"],
		["GET", "/api/chats/a%00b"],
		["GET", "/api/chats/a%0ab"],
		["GET", "/api/chats/a%7fb"],
		// Not valid percent encoding: refused, never guessed.
		["GET", "/api/chats/%E0%A4%A"],
		["GET", "/api/chats/%zz"],
		["POST", "/api/graph/sources%2f..%2fimport"],
	]) {
		assert.equal(phoneRouteAllowed(method, p), false, `${method} ${p}`);
		assert.equal(phoneWriteFor(method, p), null, `${method} ${p}`);
	}
	// One decode only: an encoded percent sign stays a plain chat id.
	assert.equal(phoneRouteAllowed("GET", "/api/chats/chat%2520a"), true);
	assert.equal(phoneRouteAllowed("GET", "/api/chats/chat%20a"), true);
});

// ─── Unit: phone writes (D-015) ──────────────────────────────────────────

test("phone writes: only POST /api/graph/sources has a checked body", () => {
	assert.ok(phoneWriteFor("POST", "/api/graph/sources"));
	assert.equal(phoneWriteFor("DELETE", "/api/graph/sources"), null);
	assert.equal(phoneWriteFor("POST", "/api/chat"), null);
	assert.equal(phoneWriteFor("POST", "/api/graph//sources"), null);
});

test("folder check: the 5 actions with their exact keys pass", () => {
	for (const body of [
		{ action: "create-folder", name: "Databases", parentId: null },
		{ action: "create-folder", name: "Postgres", parentId: "folder_1" },
		{ action: "rename-folder", id: "folder_1", name: "Data" },
		{ action: "rename-source", id: "chat_1", name: "SQL joins" },
		{ action: "move", kind: "source", id: "chat_1", parentId: "folder_1" },
		{ action: "move", kind: "folder", id: "folder_2", parentId: null },
		{ action: "delete-folder", id: "folder_1" },
		{ action: "rename-folder", id: "folder_1", name: "x".repeat(MAX_FOLDER_TEXT) },
		{ action: "rename-folder", id: "folder_1", name: "  Data  " },
	]) assert.equal(checkFolderAction(body), null, JSON.stringify(body));
});

test("folder check: wrong shapes, extra keys, long or multi-line names are refused", () => {
	for (const body of [
		null,
		[],
		"create-folder",
		{},
		{ action: "delete-sources", id: "chat_1" },
		{ action: "__proto__", id: "x" },
		{ action: "create-folder", name: "A" },
		{ action: "create-folder", name: "A", parentId: null, extra: 1 },
		{ action: "create-folder", name: "", parentId: null },
		{ action: "create-folder", name: "   ", parentId: null },
		{ action: "create-folder", name: 5, parentId: null },
		{ action: "create-folder", name: "A", parentId: 3 },
		{ action: "create-folder", name: "A", parentId: "" },
		{ action: "create-folder", name: "x".repeat(MAX_FOLDER_TEXT + 1), parentId: null },
		{ action: "create-folder", name: "two\nlines", parentId: null },
		{ action: "create-folder", name: "tab\there", parentId: null },
		{ action: "create-folder", name: "sep\u2028here", parentId: null },
		{ action: "rename-folder", id: "", name: "A" },
		{ action: "rename-folder", id: "f".repeat(MAX_FOLDER_TEXT + 1), name: "A" },
		{ action: "rename-folder", id: "bad\u0000id", name: "A" },
		{ action: "move", kind: "chat", id: "chat_1", parentId: null },
		{ action: "move", id: "chat_1", parentId: null },
		{ action: "delete-folder", id: "folder_1", parentId: null },
	]) assert.notEqual(checkFolderAction(body), null, JSON.stringify(body));
});

// ─── Unit: store ─────────────────────────────────────────────────────────

test("store starts empty, writes owner-only and keeps token hashes only", () => {
	const file = tempFile();
	const store = createPhoneAccessStore(file);
	assert.deepEqual(store.read(), { version: 1, enabled: false, port: 47821, devices: [], trustedNetworks: [] });
	store.update((s: any) => ({ ...s, enabled: true, devices: [{ id: "dev_1", name: "Phone", tokenHash: hashToken("tok"), createdAt: "x", lastSeenAt: "x" }] }));
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.equal(store.read().enabled, true);
	assert.equal(fs.readFileSync(file, "utf8").includes("\"tok\""), false);
	assert.deepEqual(fs.readdirSync(path.dirname(file)), ["phone-access.json"], "no temp files remain");
});

test("store refuses a newer format and drops malformed devices", () => {
	const file = tempFile();
	fs.writeFileSync(file, JSON.stringify({ version: 2 }));
	assert.throws(() => createPhoneAccessStore(file).read(), /newer/);
	fs.writeFileSync(file, JSON.stringify({ version: 1, enabled: true, devices: [null, { id: 3 }, { id: "ok", tokenHash: "aa" }] }));
	assert.deepEqual(createPhoneAccessStore(file).read().devices.map((d: any) => d.id), ["ok"]);
	fs.writeFileSync(file, JSON.stringify({ version: 1, trustedNetworks: [null, "10.0.0.0/8", { cidr: "192.168.1.0/24", trustedAt: "x" }, { cidr: "192.168.1.0/99" }, { cidr: "nonsense" }] }));
	assert.deepEqual(createPhoneAccessStore(file).read().trustedNetworks, [{ cidr: "192.168.1.0/24", trustedAt: "x" }]);
});

// ─── Unit: networks (item 3: Tailscale and trusted networks only) ────────

test("addresses carry the network of each local address", () => {
	const result = reachableAddresses({
		en0: [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", internal: false }],
		en1: [{ address: "10.20.30.40", netmask: "255.255.0.0", cidr: "10.20.30.40/16", family: "IPv4", internal: false }],
		en2: [{ address: "172.16.5.9", family: "IPv4", internal: false }],
		utun4: [{ address: "100.101.102.103", netmask: "255.255.255.255", family: "IPv4", internal: false }],
	});
	assert.deepEqual(result.map((a: any) => [a.address, a.kind, a.network]), [
		["100.101.102.103", "tailscale", "100.64.0.0/10"],
		["192.168.1.20", "lan", "192.168.1.0/24"],
		["10.20.30.40", "lan", "10.20.0.0/16"],
		["172.16.5.9", "lan", null],
	]);
});

test("a 100.64/10 address on a Wi-Fi interface (carrier NAT) is a local network, not Tailscale", () => {
	const addresses = reachableAddresses({
		en0: [{ address: "100.70.1.5", netmask: "255.255.252.0", family: "IPv4", internal: false }],
		utun4: [{ address: "100.101.102.103", netmask: "255.255.255.255", family: "IPv4", internal: false }],
	});
	assert.deepEqual(addresses.map((a: any) => [a.address, a.kind, a.network]), [
		["100.101.102.103", "tailscale", "100.64.0.0/10"],
		["100.70.1.5", "lan", "100.70.0.0/22"],
	]);
	const context = { addresses, trustedNetworks: [{ cidr: "100.70.0.0/22" }] };
	assert.equal(connectionAllowed({ localAddress: "100.70.1.5", remoteAddress: "100.70.1.9" }, context), false, "a carrier-NAT network cannot be trusted");
	assert.equal(connectionAllowed({ localAddress: "100.101.102.103", remoteAddress: "100.90.1.2" }, context), true);
});

test("Tailscale is known by its interface name on macOS, Windows and Linux", () => {
	const kind = (name: string) => reachableAddresses({ [name]: [{ address: "100.101.102.103", netmask: "255.255.255.255", family: "IPv4", internal: false }] })[0].kind;
	for (const name of ["utun4", "Tailscale", "tailscale0"]) assert.equal(kind(name), "tailscale", name);
	// The same range on another interface is carrier NAT.
	for (const name of ["Wi-Fi", "Ethernet 2", "wlan0", "Not Tailscale", "Tailscale guest"]) assert.equal(kind(name), "lan", name);
});

test("only a private network of /16 or smaller can be trusted", () => {
	for (const cidr of ["192.168.1.0/24", "10.20.0.0/16", "172.16.4.0/22", "10.0.0.8/29"]) assert.equal(trustableNetwork(cidr), true, cidr);
	for (const cidr of ["10.0.0.0/8", "172.16.0.0/12", "0.0.0.0/0", "8.8.8.0/24", "100.70.0.0/22", "169.254.0.0/16", "100.64.0.0/10", "192.168.1.0/99", "nonsense", null]) assert.equal(trustableNetwork(cidr), false, String(cidr));
	const file = tempFile();
	fs.writeFileSync(file, JSON.stringify({ version: 1, trustedNetworks: [{ cidr: "10.0.0.0/8" }, { cidr: "192.168.1.0/24" }] }));
	assert.deepEqual(createPhoneAccessStore(file).read().trustedNetworks.map((n: any) => n.cidr), ["192.168.1.0/24"], "the store drops a network that cannot be trusted");
});

test("connections: loopback, Tailscale to Tailscale, and trusted local networks only", () => {
	const addresses = reachableAddresses({
		en0: [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", internal: false }],
		en1: [{ address: "10.0.0.7", netmask: "255.255.255.0", family: "IPv4", internal: false }],
		utun4: [{ address: "100.101.102.103", netmask: "255.255.255.255", family: "IPv4", internal: false }],
	});
	const trusted = { addresses, trustedNetworks: [{ cidr: "192.168.1.0/24" }] };
	const none = { addresses, trustedNetworks: [] };
	const allowed = (local: string, remote: string, context = trusted) => connectionAllowed({ localAddress: local, remoteAddress: remote }, context);
	assert.equal(allowed("127.0.0.1", "127.0.0.1", none), true, "this Mac itself");
	assert.equal(allowed("::ffff:127.0.0.1", "::ffff:127.0.0.1", none), true);
	assert.equal(allowed("100.101.102.103", "100.90.1.2", none), true, "Tailscale is always allowed");
	assert.equal(allowed("100.101.102.103", "192.168.1.33", none), false, "Tailscale address, but not from the tailnet");
	assert.equal(allowed("192.168.1.20", "192.168.1.33", none), false, "no trusted network");
	assert.equal(allowed("192.168.1.20", "192.168.1.33"), true, "the trusted network");
	assert.equal(allowed("::ffff:192.168.1.20", "::ffff:192.168.1.33"), true);
	assert.equal(allowed("192.168.1.20", "192.168.2.33"), false, "from outside the trusted network");
	assert.equal(allowed("10.0.0.7", "10.0.0.8"), false, "another, untrusted network");
	assert.equal(allowed("192.168.1.99", "192.168.1.33"), false, "not an address of this Mac now");
	assert.equal(allowed("", "192.168.1.33"), false);
	assert.equal(allowed("192.168.1.20", ""), false);
	assert.equal(allowed("fe80::1", "fe80::2"), false, "no IPv6 outside loopback");
});

test("addresses list Tailscale first and skip loopback and IPv6", () => {
	const result = reachableAddresses({
		lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
		en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }, { address: "fe80::1", family: "IPv6", internal: false }],
		utun4: [{ address: "100.101.102.103", family: "IPv4", internal: false }],
	});
	assert.deepEqual(result.map((a: any) => [a.address, a.kind]), [["100.101.102.103", "tailscale"], ["192.168.1.20", "lan"]]);
});

// ─── Integration: gateway over real HTTP ─────────────────────────────────

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

type Confirm = (device: { name: string; address: string }, signal: AbortSignal) => Promise<boolean>;

async function harness(options: { confirmPairing?: Confirm | null; confirmTimeoutMs?: number; pairGoneMs?: number; pairResultKeepMs?: number; onPairingRefused?: (info: { name: string; reason: string }) => void; allowLoopback?: boolean | (() => boolean); host?: string; now?: () => number; upstream?: http.RequestListener; onPairingBlocked?: (info: { address: string }) => void; networkInterfaces?: () => Record<string, any[]>; writeBodyTimeoutMs?: number } = {}) {
	const seen: Seen[] = [];
	const upstream = http.createServer(options.upstream ?? ((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
			res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "a=b" });
			res.end(JSON.stringify({ ok: true }));
		});
	}));
	await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
	const upstreamURL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
	const storeFile = tempFile();
	const store = createPhoneAccessStore(storeFile);
	const paired: Array<{ id: string; name: string }> = [];
	const tlsDir = path.join(path.dirname(storeFile), "tls");
	const logs: string[] = [];
	const gateway = createPhoneGateway({ store, tlsDir, log: (line: string) => logs.push(line), target: () => ({ url: upstreamURL, secret: SECRET }), info: { name: "test-mac", version: "0.0.0" }, now: options.now, onPaired: (d: { id: string; name: string }) => paired.push(d), onPairingBlocked: options.onPairingBlocked, networkInterfaces: options.networkInterfaces, writeBodyTimeoutMs: options.writeBodyTimeoutMs, allowLoopback: options.allowLoopback, confirmPairing: options.confirmPairing === null ? undefined : (options.confirmPairing ?? (async () => true)), confirmTimeoutMs: options.confirmTimeoutMs, pairGoneMs: options.pairGoneMs, pairResultKeepMs: options.pairResultKeepMs, onPairingRefused: options.onPairingRefused });
	const addr = await gateway.start({ host: options.host ?? "127.0.0.1", port: 0 });
	const base = `https://127.0.0.1:${addr.port}`;
	const fetch = pinnedFetch(gateway.pin());
	const close = async () => {
		await fetch.close();
		await gateway.stop();
		await new Promise<void>((r) => upstream.close(() => r()));
	};
	// The whole pairing, as the phone does it: POST, then poll until the Mac answers.
	const pair = async (code: string, origin = base) => pairAndPoll(fetch, origin, { code, deviceName: "iPhone" });
	// The POST only (202 with a pairing id, or a refusal).
	const startPair = async (code: string, origin = base) => fetch(`${origin}/phone/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, deviceName: "iPhone" }) });
	const poll = async (pairingId: string) => fetch(`${base}/phone/v1/pair/${pairingId}`);
	return { seen, store, tlsDir, gateway, base, port: addr.port as number, close, pair, startPair, poll, upstream, paired, fetch, logs };
}

test("pairing: one use, no code without a session, wrong code refused", async () => {
	const h = await harness();
	try {
		assert.equal((await h.pair("anything")).status, 401, "no pairing session");
		const { code } = h.gateway.startPairing();
		assert.equal((await h.pair("wrong-code")).status, 401);
		const ok = await h.pair(code);
		assert.equal(ok.status, 200);
		const body = await ok.json();
		assert.match(body.token, /^[A-Za-z0-9_-]{40,}$/);
		assert.equal(body.server.name, "test-mac");
		assert.equal((await h.pair(code)).status, 401, "second use refused");
		const devices = h.store.read().devices;
		assert.equal(devices.length, 1);
		assert.equal(devices[0].name, "iPhone");
		assert.equal(devices[0].tokenHash, hashToken(body.token));
		assert.deepEqual(h.paired, [{ id: body.deviceId, name: "iPhone" }], "onPaired fires once, for the successful pair only");
	} finally {
		await h.close();
	}
});

// ─── Item 5: the Mac allows each new phone (poll, like RFC 8628) ─────────

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("pairing: the right code gives a pairing id; the phone polls until the user allows it", async () => {
	let allow!: (value: boolean) => void;
	const asked: Array<{ name: string; address: string }> = [];
	const h = await harness({ confirmPairing: (device) => {
		asked.push(device);
		return new Promise<boolean>((r) => (allow = r));
	} });
	try {
		const { code } = h.gateway.startPairing();
		const start = await h.startPair(code);
		assert.equal(start.status, 202);
		const pending = await start.json();
		assert.equal(pending.status, "pending");
		assert.match(pending.pairingId, /^[A-Za-z0-9_-]{43}$/);
		assert.equal(pending.pollAfterMs, PAIR_POLL_MS);
		assert.equal(pending.expiresInMs, PAIR_CONFIRM_MS);
		assert.equal(pending.protocol, 3);
		assert.deepEqual(Object.keys(pending).sort(), ["expiresInMs", "pairingId", "pollAfterMs", "protocol", "status"], "no token before Allow");
		while (!asked.length) await tick();
		assert.deepEqual(asked, [{ name: "iPhone", address: "127.0.0.1" }]);
		assert.equal((await h.startPair(code)).status, 401, "the code is spent once the Mac asks");

		const waiting = await h.poll(pending.pairingId);
		assert.equal(waiting.status, 202);
		assert.deepEqual(await waiting.json(), { status: "pending", pollAfterMs: PAIR_POLL_MS });
		assert.deepEqual(h.store.read().devices, [], "no device before the user allows it");

		allow(true);
		await tick();
		const done = await h.poll(pending.pairingId);
		assert.equal(done.status, 200);
		const body = await done.json();
		assert.equal(body.status, "paired");
		assert.equal(body.protocol, 3);
		assert.match(body.token, /^[A-Za-z0-9_-]{40,}$/);
		assert.equal(h.store.read().devices.length, 1);
		assert.equal(h.store.read().devices[0].tokenHash, hashToken(body.token));
		assert.deepEqual(h.paired.map((d) => d.name), ["iPhone"]);

		const again = await h.poll(pending.pairingId);
		assert.equal(again.status, 404, "the token is given one time");
		assert.deepEqual(await again.json(), { error: "This pairing is not known or has ended. Show a new QR code on the computer." });
	} finally {
		await h.close();
	}
});

test("pairing: an unknown or malformed pairing id gives 404 and never pairs", async () => {
	const h = await harness();
	try {
		for (const id of ["x".repeat(43), "short", "a/b", "a%20b", "x".repeat(44)]) {
			const res = await h.poll(id);
			assert.equal(res.status, 404, id);
		}
		// The URL parser resolves "%2e%2e" to "/phone/v1/": not a pairing, so the token check answers.
		assert.equal((await h.poll("%2e%2e")).status, 401);
		const res = await h.fetch(`${h.base}/phone/v1/pair/${"y".repeat(43)}`, { method: "POST" });
		assert.equal(res.status, 401, "only GET polls a pairing; any other method needs a token");
		assert.deepEqual(h.store.read().devices, []);
	} finally {
		await h.close();
	}
});

test("pairing: a phone that the user does not allow gets 403 and no token", async () => {
	const refused: Array<{ name: string; reason: string }> = [];
	const h = await harness({ confirmPairing: async () => false, onPairingRefused: (info) => refused.push(info) });
	try {
		const { code } = h.gateway.startPairing();
		const res = await h.pair(code);
		assert.equal(res.status, 403);
		assert.deepEqual(await res.json(), { error: "The computer did not allow this phone. Show a new QR code on the computer to try again." });
		assert.deepEqual(h.store.read().devices, []);
		assert.deepEqual(h.paired, []);
		assert.deepEqual(refused, [{ name: "iPhone", reason: "denied" }]);
		assert.equal((await h.startPair(code)).status, 401, "the code is spent");
	} finally {
		await h.close();
	}
});

test("pairing: no answer on the Mac in time gives 408 and closes the prompt", async () => {
	const refused: Array<{ name: string; reason: string }> = [];
	let seenSignal = null as AbortSignal | null;
	const h = await harness({
		confirmTimeoutMs: 50,
		confirmPairing: (_device, signal) => {
			seenSignal = signal;
			return new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(false)));
		},
		onPairingRefused: (info) => refused.push(info),
	});
	try {
		const { code } = h.gateway.startPairing();
		const res = await h.pair(code);
		assert.equal(res.status, 408);
		assert.deepEqual(await res.json(), { error: "No one allowed this phone on the computer in time. Show a new QR code on the computer, and then try again." });
		assert.equal(seenSignal!.aborted, true, "the prompt is closed");
		assert.deepEqual(h.store.read().devices, []);
		assert.deepEqual(refused, [{ name: "iPhone", reason: "timeout" }]);
	} finally {
		await h.close();
	}
});

test("pairing: a short network gap while the phone polls does not end the pairing", async () => {
	let allow!: (value: boolean) => void;
	const h = await harness({ pairGoneMs: 200, confirmPairing: () => new Promise<boolean>((r) => (allow = r)) });
	try {
		const { code } = h.gateway.startPairing();
		const { pairingId } = await (await h.startPair(code)).json();
		await tick(120); // no poll for a while, but less than pairGoneMs
		assert.equal((await h.poll(pairingId)).status, 202);
		await tick(120);
		allow(true);
		await tick();
		assert.equal((await h.poll(pairingId)).status, 200, "the pairing survived the gaps");
	} finally {
		await h.close();
	}
});

test("pairing: a phone that stops polling closes the prompt; a late Allow adds nothing", async () => {
	const refused: Array<{ name: string; reason: string }> = [];
	let allow!: (value: boolean) => void;
	let seenSignal = null as AbortSignal | null;
	const h = await harness({
		pairGoneMs: 40,
		confirmPairing: (_device, signal) => {
			seenSignal = signal;
			return new Promise<boolean>((r) => (allow = r));
		},
		onPairingRefused: (info) => refused.push(info),
	});
	try {
		const { code } = h.gateway.startPairing();
		const { pairingId } = await (await h.startPair(code)).json();
		while (!seenSignal?.aborted) await tick();
		allow(true);
		await tick(20);
		assert.equal((await h.poll(pairingId)).status, 404);
		assert.deepEqual(h.store.read().devices, [], "no token for a phone that left");
		assert.deepEqual(refused, [{ name: "iPhone", reason: "left" }]);
	} finally {
		await h.close();
	}
});

test("pairing: an allowed phone that never collects its token gets no device", async () => {
	const refused: Array<{ name: string; reason: string }> = [];
	const h = await harness({ pairGoneMs: 10_000, pairResultKeepMs: 40, confirmPairing: async () => true, onPairingRefused: (info) => refused.push(info) });
	try {
		const { code } = h.gateway.startPairing();
		const { pairingId } = await (await h.startPair(code)).json();
		await tick(100);
		assert.equal((await h.poll(pairingId)).status, 404);
		assert.deepEqual(h.store.read().devices, []);
		assert.deepEqual(h.paired, []);
		assert.deepEqual(refused, [{ name: "iPhone", reason: "left" }]);
	} finally {
		await h.close();
	}
});

test("pairing: a prompt that fails gives 500 with a clear text and no device", async () => {
	const refused: Array<{ name: string; reason: string }> = [];
	const h = await harness({ confirmPairing: async () => { throw new Error("no window"); }, onPairingRefused: (info) => refused.push(info) });
	try {
		const { code } = h.gateway.startPairing();
		const res = await h.pair(code);
		assert.equal(res.status, 500);
		assert.deepEqual(await res.json(), { error: "The computer could not ask you to allow this phone. Show a new QR code on the computer, and then try again." });
		assert.deepEqual(h.store.read().devices, []);
		assert.deepEqual(refused, [{ name: "iPhone", reason: "error" }]);
		assert.ok(h.logs.some((line) => /no window/.test(line)));
	} finally {
		await h.close();
	}
});

test("pairing: with no way to ask, the gateway allows no phone", async () => {
	const h = await harness({ confirmPairing: null });
	try {
		const { code } = h.gateway.startPairing();
		assert.equal((await h.pair(code)).status, 403);
		assert.deepEqual(h.store.read().devices, []);
	} finally {
		await h.close();
	}
});

test("pairing: a gateway stopped while the Mac asks adds no device", async () => {
	let allow!: (value: boolean) => void;
	let seenSignal = null as AbortSignal | null;
	const h = await harness({ confirmPairing: (_device, signal) => {
		seenSignal = signal;
		return new Promise<boolean>((r) => (allow = r));
	} });
	try {
		const { code } = h.gateway.startPairing();
		await h.startPair(code);
		while (!seenSignal) await tick();
		await h.gateway.stop();
		assert.equal(seenSignal!.aborted, true, "the prompt is closed");
		allow(true);
		await tick(20);
		assert.deepEqual(h.store.read().devices, []);
	} finally {
		await h.close();
	}
});

test("pairing: an expired code is refused", async () => {
	let t = 1_000_000;
	const h = await harness({ now: () => t });
	try {
		const { code } = h.gateway.startPairing();
		t += PAIRING_TTL_MS + 1;
		assert.equal((await h.pair(code)).status, 401);
	} finally {
		await h.close();
	}
});

test("pairing: 10 wrong codes block that address only; the code still pairs from another address", async () => {
	const blocked: Array<{ address: string }> = [];
	// "::" takes IPv4 (127.0.0.1) and IPv6 (::1): two remote addresses on one Mac.
	const h = await harness({ host: "::", onPairingBlocked: (info: { address: string }) => blocked.push(info) });
	try {
		const { code } = h.gateway.startPairing();
		for (let i = 0; i < 9; i++) assert.equal((await h.pair(`bad-${i}`)).status, 401);
		assert.deepEqual(blocked, [], "9 wrong codes do not block");
		assert.equal((await h.pair("bad-9")).status, 401);
		assert.deepEqual(blocked, [{ address: "127.0.0.1" }], "the 10th wrong code blocks the address once");
		const refused = await h.pair(code);
		assert.equal(refused.status, 429, "a blocked address cannot pair, also with the right code");
		assert.deepEqual(await refused.json(), { error: "Too many wrong pairing codes came from this device. Show a new QR code on the computer." });
		assert.equal((await h.pair("bad-10")).status, 429);
		assert.equal(blocked.length, 1, "the block is reported one time");
		// Another address still pairs with the same code.
		const ok = await h.pair(code, `https://[::1]:${h.port}`);
		assert.equal(ok.status, 200);
		// A new code clears the block.
		const second = h.gateway.startPairing();
		assert.equal((await h.pair(second.code)).status, 200);
	} finally {
		await h.close();
	}
});

test("pairing: wrong codes count against the active code only", async () => {
	const h = await harness();
	try {
		for (let i = 0; i < 20; i++) assert.equal((await h.pair(`bad-${i}`)).status, 401, "no code: refused, no lockout");
		const { code } = h.gateway.startPairing();
		for (let i = 0; i < 5; i++) await h.pair(`bad-${i}`);
		const again = h.gateway.startPairing(); // a new code resets the count
		for (let i = 0; i < 9; i++) await h.pair(`bad-${i}`);
		assert.equal((await h.pair(again.code)).status, 200);
		assert.equal((await h.pair(code)).status, 401, "the replaced code is gone");
	} finally {
		await h.close();
	}
});

test("requests without a valid token are refused and never reach the server", async () => {
	const h = await harness();
	try {
		for (const auth of [undefined, "Bearer short", "Bearer " + "x".repeat(43), "Basic abc"]) {
			const res = await h.fetch(`${h.base}/api/chats`, { headers: auth ? { authorization: auth } : {} });
			assert.equal(res.status, 401, String(auth));
		}
		assert.equal(h.seen.length, 0);
	} finally {
		await h.close();
	}
});

async function pairedToken(h: Awaited<ReturnType<typeof harness>>) {
	const { code } = h.gateway.startPairing();
	return (await (await h.pair(code)).json()).token as string;
}

test("allowed requests reach the server with the desktop secret and without phone headers", async () => {
	const h = await harness();
	try {
		const token = await pairedToken(h);
		const res = await h.fetch(`${h.base}/api/chat?x=1`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", cookie: "evil=1", origin: "https://evil.invalid", "x-orbitutor-desktop": "forged" },
			body: JSON.stringify({ chatId: "chat_1", input: { type: "text", text: "hi" } }),
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("set-cookie"), null, "cookies do not pass back");
		assert.equal(h.seen.length, 1);
		const req = h.seen[0]!;
		assert.equal(req.method, "POST");
		assert.equal(req.url, "/api/chat?x=1");
		assert.equal(req.headers["x-orbitutor-desktop"], SECRET);
		assert.equal(req.headers.authorization, undefined);
		assert.equal(req.headers.cookie, undefined);
		assert.equal(req.headers.origin, undefined);
		assert.deepEqual(JSON.parse(req.body), { chatId: "chat_1", input: { type: "text", text: "hi" } });
	} finally {
		await h.close();
	}
});

test("refused routes return 403 and never reach the server", async () => {
	const h = await harness();
	try {
		const token = await pairedToken(h);
		const res = await h.fetch(`${h.base}/api/keys`, { headers: { authorization: `Bearer ${token}` } });
		assert.equal(res.status, 403);
		assert.equal(h.seen.length, 0);
	} finally {
		await h.close();
	}
});

test("ping answers a paired phone; a revoked phone is refused", async () => {
	const h = await harness();
	try {
		const token = await pairedToken(h);
		const ping = await h.fetch(`${h.base}/phone/v1/ping`, { headers: { authorization: `Bearer ${token}` } });
		assert.equal(ping.status, 200);
		const { deviceId } = await ping.json();
		h.gateway.revoke(deviceId);
		assert.equal((await h.fetch(`${h.base}/phone/v1/ping`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
	} finally {
		await h.close();
	}
});

test("a token not used for 30 days expires: 401, and the device is removed", async () => {
	let t = Date.parse("2026-12-01T00:00:00Z");
	const h = await harness({ now: () => t });
	try {
		assert.equal(TOKEN_IDLE_EXPIRY_MS, 30 * 24 * 60 * 60 * 1000);
		const token = await pairedToken(h);
		const ping = () => h.fetch(`${h.base}/phone/v1/ping`, { headers: { authorization: `Bearer ${token}` } });
		// Each use moves the expiry forward.
		t += TOKEN_IDLE_EXPIRY_MS - 60_000;
		assert.equal((await ping()).status, 200, "used one minute before the expiry");
		t += TOKEN_IDLE_EXPIRY_MS - 60_000;
		assert.equal((await ping()).status, 200, "the last use started a new 30 days");
		t += TOKEN_IDLE_EXPIRY_MS + 1;
		const expired = await ping();
		assert.equal(expired.status, 401);
		assert.deepEqual(await expired.json(), { error: "This phone is not paired, or its pairing was removed." });
		assert.deepEqual(h.store.read().devices, [], "the expired device is removed");
		assert.ok(h.logs.some((line) => /expired/.test(line)));
	} finally {
		await h.close();
	}
});

test("expired devices are removed when the gateway starts and when the list is read", async () => {
	const t = Date.parse("2026-12-01T00:00:00Z");
	const storeFile = tempFile();
	const store = createPhoneAccessStore(storeFile);
	const tlsDir = path.join(path.dirname(storeFile), "tls");
	loadOrCreateCertificate(tlsDir); // a new certificate would remove every device
	const old = new Date(t - TOKEN_IDLE_EXPIRY_MS - 1).toISOString();
	const fresh = new Date(t - 1000).toISOString();
	store.write({ version: 1, enabled: true, port: 0, devices: [
		{ id: "dev_old", name: "Old", tokenHash: hashToken("old"), createdAt: old, lastSeenAt: old },
		{ id: "dev_new", name: "New", tokenHash: hashToken("new"), createdAt: old, lastSeenAt: fresh },
		{ id: "dev_nodate", name: "No date", tokenHash: hashToken("x") },
	] });
	const gateway = createPhoneGateway({ store, tlsDir, target: () => ({ url: "http://127.0.0.1:1" }), now: () => t });
	await gateway.start({ host: "127.0.0.1", port: 0 });
	try {
		assert.deepEqual(store.read().devices.map((d: any) => d.id), ["dev_new"], "a device with no valid date counts as expired");
		store.update((s: any) => ({ ...s, devices: [...s.devices, { id: "dev_old2", name: "Old 2", tokenHash: hashToken("old2"), createdAt: old, lastSeenAt: old }] }));
		assert.deepEqual(gateway.devices().map((d: any) => d.id), ["dev_new"]);
		assert.deepEqual(store.read().devices.map((d: any) => d.id), ["dev_new"]);
	} finally {
		await gateway.stop();
	}
});

test("server-sent events stream through chunk by chunk", async () => {
	let release: () => void = () => {};
	const h = await harness({
		upstream: (_req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write("data: first\n\n");
			release = () => res.end("data: last\n\n");
		},
	});
	try {
		const token = await pairedToken(h);
		const res = await h.fetch(`${h.base}/api/chats/chat_1/stream`, { headers: { authorization: `Bearer ${token}` } });
		const reader = res.body!.getReader();
		const first = new TextDecoder().decode((await reader.read()).value);
		assert.equal(first, "data: first\n\n", "first event arrives before the upstream ends");
		release();
		let rest = "";
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			rest += new TextDecoder().decode(value);
		}
		assert.equal(rest, "data: last\n\n");
	} finally {
		await h.close();
	}
});

test("a phone that disconnects closes the upstream request", async () => {
	let upstreamClosed: () => void = () => {};
	const closed = new Promise<void>((r) => (upstreamClosed = r));
	const h = await harness({
		upstream: (req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write("data: open\n\n");
			req.on("close", () => upstreamClosed());
		},
	});
	try {
		const token = await pairedToken(h);
		const controller = new AbortController();
		const res = await h.fetch(`${h.base}/api/events`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
		await res.body!.getReader().read();
		controller.abort();
		await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error("upstream not closed")), 2000))]);
		await new Promise((r) => setTimeout(r, 100));
		// A normal disconnect (the app goes to the background) is not an error.
		assert.deepEqual(h.logs.filter((l) => l.includes("upstream error")), []);
	} finally {
		await h.close();
	}
});

test("a phone that disconnects before the server answers is not an upstream error", async () => {
	let upstreamClosed: () => void = () => {};
	const closed = new Promise<void>((r) => (upstreamClosed = r));
	let arrived: () => void = () => {};
	const reached = new Promise<void>((r) => (arrived = r));
	const h = await harness({
		upstream: (req) => {
			// No answer yet, like a turn that waits for the model.
			req.on("close", () => upstreamClosed());
			arrived();
		},
	});
	try {
		const token = await pairedToken(h);
		const controller = new AbortController();
		const res = h.fetch(`${h.base}/api/chats`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal }).catch(() => null);
		await reached;
		controller.abort();
		await res;
		await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error("upstream not closed")), 2000))]);
		await new Promise((r) => setTimeout(r, 100));
		assert.deepEqual(h.logs.filter((l) => l.includes("upstream error")), []);
	} finally {
		await h.close();
	}
});

test("revoke closes the device's open streams on both sides; other devices keep theirs", async () => {
	const upstreamClosed: string[] = [];
	const h = await harness({
		upstream: (req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write("data: open\n\n");
			req.on("close", () => upstreamClosed.push(req.url!));
		},
	});
	try {
		const tokenA = await pairedToken(h);
		const tokenB = await pairedToken(h);
		const idA = (await (await h.fetch(`${h.base}/phone/v1/ping`, { headers: { authorization: `Bearer ${tokenA}` } })).json()).deviceId;
		const open = async (token: string, p: string) => {
			const res = await h.fetch(`${h.base}${p}`, { headers: { authorization: `Bearer ${token}` } });
			const reader = res.body!.getReader();
			await reader.read(); // the first event arrived: the stream is open
			return reader;
		};
		const events = await open(tokenA, "/api/events");
		const turn = await open(tokenA, "/api/chats/chat_1/stream");
		const other = await open(tokenB, "/api/events?b=1");

		h.gateway.revoke(idA);

		const ended = (reader: ReadableStreamDefaultReader<Uint8Array>) =>
			Promise.race([
				reader.read().then((r) => r.done, () => true),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
			]);
		assert.equal(await ended(events), true, "the event stream closed on the phone side");
		assert.equal(await ended(turn), true, "the turn stream closed on the phone side");
		await new Promise((r) => setTimeout(r, 100));
		assert.deepEqual(upstreamClosed.sort(), ["/api/chats/chat_1/stream", "/api/events"], "both upstream requests closed");
		// The other device's stream stays open.
		const stillOpen = await Promise.race([other.read().then(() => "data"), new Promise((r) => setTimeout(() => r("open"), 200))]);
		assert.equal(stillOpen, "open");
		assert.deepEqual(h.logs.filter((l) => l.includes("upstream error")), [], "a revoke is not an upstream error");
		await other.cancel();
	} finally {
		await h.close();
	}
});

test("an unreachable server gives 502", async () => {
	const h = await harness();
	try {
		const token = await pairedToken(h);
		await new Promise<void>((r) => h.upstream.close(() => r()));
		const res = await h.fetch(`${h.base}/api/chats`, { headers: { authorization: `Bearer ${token}` } });
		assert.equal(res.status, 502);
		assert.match(h.logs.join("\n"), /upstream error .*ECONNREFUSED/, "a real failure is still logged");
	} finally {
		await h.gateway.stop();
	}
});

// ─── TLS: certificate, pin, HTTPS only ───────────────────────────────────

test("the certificate is a valid self-signed P-256 certificate, and the pin is the SPKI SHA-256", () => {
	const { key, cert } = createCertificate();
	const x509 = new crypto.X509Certificate(cert);
	assert.equal(x509.subject, "CN=OrbiTutor Phone Access");
	assert.equal(x509.issuer, x509.subject);
	assert.equal(x509.ca, false);
	assert.ok(x509.verify(x509.publicKey), "self-signed signature is valid");
	assert.ok(new Date(x509.validTo).getTime() > Date.now() + 10 * 365 * 24 * 3600 * 1000);
	const spki = crypto.createPublicKey(key).export({ type: "spki", format: "der" });
	assert.equal(spkiPin(cert), `sha256/${crypto.createHash("sha256").update(spki).digest("base64")}`);
	assert.throws(() => checkPair(createCertificate().key, cert), /does not match/);
});

test("the key file is private, a restart keeps the pin, a damaged pair makes a new one", () => {
	const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lh-phone-tls-")), "tls");
	const first = loadOrCreateCertificate(dir);
	assert.equal(first.created, true);
	assert.equal(fs.statSync(path.join(dir, "key.pem")).mode & 0o777, 0o600);
	const again = loadOrCreateCertificate(dir);
	assert.equal(again.created, false);
	assert.equal(again.pin, first.pin);
	fs.writeFileSync(path.join(dir, "cert.pem"), "damaged");
	const logs: string[] = [];
	const rotated = loadOrCreateCertificate(dir, { log: (l: string) => logs.push(l) });
	assert.equal(rotated.created, true);
	assert.notEqual(rotated.pin, first.pin);
	assert.match(logs.join("\n"), /not usable/);
});

test("the gateway serves HTTPS only; the pairing payload has the pin and https addresses", async () => {
	const h = await harness();
	try {
		assert.equal(PROTOCOL, 3, "3: the Mac holds the pair answer until the user allows the phone");
		const port = new URL(h.base).port;
		await assert.rejects(fetch(`http://127.0.0.1:${port}/phone/v1/ping`), "no plain HTTP answer");
		const { code } = h.gateway.startPairing();
		const payload = JSON.parse(h.gateway.pairingPayload(code));
		assert.equal(payload.lh, 3);
		assert.equal(payload.pin, h.gateway.pin());
		assert.match(payload.pin, /^sha256\/[A-Za-z0-9+/]{43}=$/);
		for (const url of payload.urls) assert.match(url, /^https:\/\//);
		assert.equal(spkiPin(fs.readFileSync(path.join(h.tlsDir, "cert.pem"))), payload.pin);
	} finally {
		await h.close();
	}
});

test("a client with a wrong pin sends nothing: the code and the server stay untouched", async () => {
	const h = await harness();
	const wrong = pinnedFetch(spkiPin(createCertificate().cert));
	try {
		const { code } = h.gateway.startPairing();
		await assert.rejects(
			wrong(`${h.base}/phone/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) }),
			(err: any) => err.cause instanceof PinMismatchError,
		);
		assert.deepEqual(wrong.checks.map((c) => c.ok), [false]);
		// The gateway saw no request: the code still works, and it counts no failure.
		assert.equal((await h.pair(code)).status, 200);
		assert.equal(h.seen.length, 0);
	} finally {
		await wrong.close();
		await h.close();
	}
});

test("a new certificate removes the paired phones; they must pair again", async () => {
	const h = await harness();
	try {
		const token = await pairedToken(h);
		const oldPin = h.gateway.pin();
		await h.gateway.stop();
		// A restart with the same files keeps the phone.
		await h.gateway.start({ host: "127.0.0.1", port: 0 });
		assert.equal(h.gateway.pin(), oldPin);
		assert.equal(h.store.read().devices.length, 1);
		await h.gateway.stop();
		// Lost key: a new certificate, a new pin, no paired phones.
		fs.rmSync(path.join(h.tlsDir, "key.pem"));
		const addr = await h.gateway.start({ host: "127.0.0.1", port: 0 });
		assert.notEqual(h.gateway.pin(), oldPin);
		assert.deepEqual(h.store.read().devices, []);
		const oldPhone = pinnedFetch(oldPin);
		await assert.rejects(oldPhone(`https://127.0.0.1:${addr.port}/phone/v1/ping`, { headers: { authorization: `Bearer ${token}` } }), (err: any) => err.cause instanceof PinMismatchError);
		await oldPhone.close();
		const newPhone = pinnedFetch(h.gateway.pin());
		assert.equal((await newPhone(`https://127.0.0.1:${addr.port}/phone/v1/ping`, { headers: { authorization: `Bearer ${token}` } })).status, 401, "the old token is gone");
		await newPhone.close();
	} finally {
		await h.close();
	}
});

const LAN_ONLY = () => ({ en0: [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", internal: false }] });
const WITH_TAILSCALE = () => ({ ...LAN_ONLY(), utun4: [{ address: "100.101.102.103", netmask: "255.255.255.255", family: "IPv4", internal: false }] });
const trustHome = (store: any) => store.update((s: any) => ({ ...s, trustedNetworks: [{ cidr: "192.168.1.0/24", trustedAt: "2026-12-03T00:00:00.000Z" }] }));

test("a connection that is not allowed closes before TLS; the code is untouched", async () => {
	const h = await harness({ allowLoopback: false });
	try {
		const { code } = h.gateway.startPairing();
		await assert.rejects(h.pair(code));
		assert.equal(h.fetch.checks.length, 0, "no TLS handshake took place");
		assert.ok(h.logs.some((line) => line === "phone access: refused a connection from 127.0.0.1 (not Tailscale or a trusted network)"));
		assert.ok(!h.logs.some((line) => /TLS handshake failed/.test(line)));
		await assert.rejects(h.pair(code));
		assert.equal(h.logs.filter((line) => /refused a connection/.test(line)).length, 1, "one log line for each address");
		assert.equal(h.seen.length, 0);
	} finally {
		await h.close();
	}
});

test("a connection that is not allowed any more is closed by a recheck", async () => {
	let allow = true;
	const h = await harness({ allowLoopback: () => allow, upstream: (_req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write("data: open\n\n"); // and never end
	} });
	try {
		const token = await pairedToken(h);
		const res = await h.fetch(`${h.base}/api/events`, { headers: { authorization: `Bearer ${token}` } });
		const reader = res.body!.getReader();
		await reader.read();
		h.gateway.recheckConnections();
		allow = false;
		h.gateway.recheckConnections();
		await assert.rejects(async () => {
			for (;;) if ((await reader.read()).done) throw new Error("ended");
		});
		assert.ok(h.logs.some((line) => /refused a connection from 127\.0\.0\.1/.test(line)));
	} finally {
		await h.close();
	}
});

test("the pairing payload has Tailscale and trusted local addresses only", async () => {
	const h = await harness({ networkInterfaces: WITH_TAILSCALE });
	try {
		const { code } = h.gateway.startPairing();
		const hosts = () => JSON.parse(h.gateway.pairingPayload(code)).urls.map((u: string) => new URL(u).hostname);
		assert.deepEqual(hosts(), ["100.101.102.103"], "the local network is not trusted yet");
		trustHome(h.store);
		assert.deepEqual(hosts(), ["100.101.102.103", "192.168.1.20"]);
		assert.deepEqual(h.gateway.addresses().map((a: any) => [a.address, a.allowed]), [["100.101.102.103", true], ["192.168.1.20", true]]);
	} finally {
		await h.close();
	}
});

test("a device record notes whether its pairing payload had a Tailscale address", async () => {
	let interfaces: () => Record<string, any[]> = LAN_ONLY;
	const h = await harness({ networkInterfaces: () => interfaces() });
	try {
		trustHome(h.store);
		const first = h.gateway.startPairing();
		const lanPayload = JSON.parse(h.gateway.pairingPayload(first.code));
		assert.deepEqual(lanPayload.urls.map((u: string) => new URL(u).hostname), ["192.168.1.20"]);
		assert.equal((await h.pair(first.code)).status, 200);

		interfaces = WITH_TAILSCALE;
		const second = h.gateway.startPairing();
		const payload = JSON.parse(h.gateway.pairingPayload(second.code));
		assert.equal(new URL(payload.urls[0]).hostname, "100.101.102.103", "Tailscale first");
		assert.equal((await h.pair(second.code)).status, 200);

		const third = h.gateway.startPairing();
		assert.equal((await h.pair(third.code)).status, 200, "a code with no payload still pairs");

		assert.deepEqual(h.store.read().devices.map((d: any) => d.tailscale), [false, true, undefined]);
	} finally {
		await h.close();
	}
});

test("the gateway lists the addresses of the network interfaces it is given", async () => {
	const h = await harness({ networkInterfaces: WITH_TAILSCALE });
	try {
		assert.deepEqual(h.gateway.addresses().map((a: any) => a.kind), ["tailscale", "lan"]);
	} finally {
		await h.close();
	}
});

// ─── Integration: phone writes (D-015) ───────────────────────────────────

function folderUpstream(folderCount: number, seen: Seen[]): http.RequestListener {
	return (req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
			res.writeHead(200, { "Content-Type": "application/json" });
			if (req.method === "GET") {
				const folders = Array.from({ length: folderCount }, (_, i) => ({ id: `folder_${i}`, name: `F${i}`, parentId: null, createdAt: "2026-11-18T00:00:00.000Z" }));
				res.end(JSON.stringify({ organization: { version: 1, folders, placements: {} }, sources: [] }));
			} else res.end(JSON.stringify({ ok: true }));
		});
	};
}

async function folderWrite(h: Awaited<ReturnType<typeof harness>>, token: string, body: string, headers: Record<string, string> = {}) {
	return h.fetch(`${h.base}/api/graph/sources`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body });
}

test("phone writes: each folder action reaches the server as checked JSON with the desktop secret", async () => {
	const seen: Seen[] = [];
	const h = await harness({ upstream: folderUpstream(3, seen) });
	try {
		const token = await pairedToken(h);
		const actions = [
			{ action: "create-folder", name: "Databases", parentId: null },
			{ action: "rename-folder", id: "folder_1", name: "Data" },
			{ action: "rename-source", id: "chat_1", name: "SQL joins" },
			{ action: "move", kind: "source", id: "chat_1", parentId: "folder_1" },
			{ action: "delete-folder", id: "folder_1" },
		];
		for (const action of actions) {
			const res = await folderWrite(h, token, JSON.stringify(action));
			assert.equal(res.status, 200, action.action);
			await res.text();
		}
		const posts = seen.filter((r) => r.method === "POST");
		assert.equal(posts.length, 5);
		assert.deepEqual(posts.map((r) => JSON.parse(r.body)), actions);
		for (const r of posts) {
			assert.equal(r.url, "/api/graph/sources");
			assert.equal(r.headers["x-orbitutor-desktop"], SECRET);
			assert.equal(r.headers["content-type"], "application/json");
			assert.equal(Number(r.headers["content-length"]), Buffer.byteLength(r.body));
			assert.equal(r.headers.authorization, undefined);
		}
		// Only the new folder reads the folder list first.
		const gets = seen.filter((r) => r.method === "GET");
		assert.equal(gets.length, 1);
		assert.equal(gets[0]!.url, "/api/graph/sources");
		assert.equal(gets[0]!.headers["x-orbitutor-desktop"], SECRET);
	} finally {
		await h.close();
	}
});

test("phone writes: bad bodies are refused and never reach the server", async () => {
	const seen: Seen[] = [];
	const h = await harness({ upstream: folderUpstream(0, seen) });
	try {
		const token = await pairedToken(h);
		const cases: Array<[string, Record<string, string>, number]> = [
			[JSON.stringify({ action: "delete-sources", ids: ["chat_1"] }), {}, 400],
			[JSON.stringify({ action: "create-folder", name: "A", parentId: null, extra: true }), {}, 400],
			[JSON.stringify({ action: "rename-folder", id: "folder_1", name: "x".repeat(MAX_FOLDER_TEXT + 1) }), {}, 400],
			[JSON.stringify({ action: "rename-folder", id: "folder_1", name: "a\nb" }), {}, 400],
			["{not json", {}, 400],
			[JSON.stringify({ action: "create-folder", name: "A", parentId: null }), { "content-type": "text/plain" }, 415],
			[JSON.stringify({ action: "rename-folder", id: "folder_1", name: "A", pad: "x".repeat(5000) }), {}, 413],
		];
		for (const [body, headers, status] of cases) {
			const res = await folderWrite(h, token, body, headers);
			assert.equal(res.status, status, body.slice(0, 60));
			const answer = await res.json();
			assert.equal(typeof answer.error, "string");
		}
		const del = await h.fetch(`${h.base}/api/graph/sources`, { method: "DELETE", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ ids: ["chat_1"] }) });
		assert.equal(del.status, 403);
		await del.text();
		assert.equal(seen.length, 0);
	} finally {
		await h.close();
	}
});

test("phone writes: a body over the limit with a wrong content-length is refused", async () => {
	const seen: Seen[] = [];
	const h = await harness({ upstream: folderUpstream(0, seen) });
	try {
		const token = await pairedToken(h);
		const big = JSON.stringify({ action: "rename-folder", id: "folder_1", name: "x".repeat(6000) });
		const res = await new Promise<number>((resolve, reject) => {
			const req = require("node:https").request(`${h.base}/api/graph/sources`, {
				method: "POST",
				rejectUnauthorized: false,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "transfer-encoding": "chunked" },
			}, (r: http.IncomingMessage) => { r.resume(); resolve(r.statusCode!); });
			req.on("error", reject);
			req.write(big.slice(0, 3000));
			req.end(big.slice(3000));
		});
		assert.equal(res, 413);
		assert.equal(seen.length, 0);
	} finally {
		await h.close();
	}
});

test(`phone writes: a new folder is refused at ${MAX_FOLDERS} folders; other actions still pass`, async () => {
	const seen: Seen[] = [];
	const h = await harness({ upstream: folderUpstream(MAX_FOLDERS, seen) });
	try {
		const token = await pairedToken(h);
		const create = await folderWrite(h, token, JSON.stringify({ action: "create-folder", name: "One more", parentId: null }));
		assert.equal(create.status, 409);
		assert.equal((await create.json()).code, "folder-limit");
		assert.equal(seen.filter((r) => r.method === "POST").length, 0);
		const rename = await folderWrite(h, token, JSON.stringify({ action: "rename-folder", id: "folder_1", name: "Data" }));
		assert.equal(rename.status, 200);
		await rename.text();
	} finally {
		await h.close();
	}
});

test("phone writes: a refused folder list read gives 502, and nothing is written", async () => {
	const seen: Seen[] = [];
	const h = await harness({
		upstream: (req, res) => {
			seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: "" });
			req.resume();
			res.writeHead(500, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "boom" }));
		},
	});
	try {
		const token = await pairedToken(h);
		const res = await folderWrite(h, token, JSON.stringify({ action: "create-folder", name: "A", parentId: null }));
		assert.equal(res.status, 502);
		await res.text();
		assert.equal(seen.filter((r) => r.method === "POST").length, 0);
	} finally {
		await h.close();
	}
});

test("phone writes: two new folders at the same time cannot both pass the limit", async () => {
	const seen: Seen[] = [];
	let folders = MAX_FOLDERS - 1;
	const h = await harness({
		upstream: (req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
				res.writeHead(200, { "Content-Type": "application/json" });
				if (req.method === "GET") {
					const list = Array.from({ length: folders }, (_, i) => ({ id: `folder_${i}`, name: `F${i}`, parentId: null, createdAt: "x" }));
					// A slow read: without the queue, both writes would see 499.
					setTimeout(() => res.end(JSON.stringify({ organization: { version: 1, folders: list, placements: {} }, sources: [] })), 50);
				} else {
					folders += 1;
					res.end(JSON.stringify({ ok: true }));
				}
			});
		},
	});
	try {
		const token = await pairedToken(h);
		const send = () => folderWrite(h, token, JSON.stringify({ action: "create-folder", name: "New", parentId: null })).then(async (r) => { await r.text(); return r.status; });
		const statuses = (await Promise.all([send(), send()])).sort();
		assert.deepEqual(statuses, [200, 409]);
		assert.equal(seen.filter((r) => r.method === "POST").length, 1);
		assert.equal(folders, MAX_FOLDERS);
	} finally {
		await h.close();
	}
});

test("phone writes: a phone removed while its write waits sends nothing", async () => {
	const seen: Seen[] = [];
	let release: () => void = () => {};
	const listRead = new Promise<void>((r) => { release = r; });
	let gotRead: () => void = () => {};
	const readStarted = new Promise<void>((r) => { gotRead = r; });
	const h = await harness({
		upstream: (req, res) => {
			req.resume();
			req.on("end", async () => {
				seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: "" });
				res.writeHead(200, { "Content-Type": "application/json" });
				if (req.method === "GET") {
					gotRead();
					await listRead;
					res.end(JSON.stringify({ organization: { version: 1, folders: [], placements: {} }, sources: [] }));
				} else res.end(JSON.stringify({ ok: true }));
			});
		},
	});
	try {
		const token = await pairedToken(h);
		const deviceId = h.store.read().devices[0].id;
		const pending = folderWrite(h, token, JSON.stringify({ action: "create-folder", name: "New", parentId: null }));
		await readStarted;
		h.gateway.revoke(deviceId);
		release();
		const res = await pending.catch(() => null);
		if (res) {
			assert.equal(res.status, 401);
			await res.text();
		}
		assert.equal(seen.filter((r) => r.method === "POST").length, 0);
	} finally {
		await h.close();
	}
});

test("phone writes: a folder list with no folders array refuses the new folder", async () => {
	const seen: Seen[] = [];
	const h = await harness({
		upstream: (req, res) => {
			req.resume();
			req.on("end", () => {
				seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: "" });
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ organization: {}, sources: [] }));
			});
		},
	});
	try {
		const token = await pairedToken(h);
		const res = await folderWrite(h, token, JSON.stringify({ action: "create-folder", name: "New", parentId: null }));
		assert.equal(res.status, 502);
		await res.text();
		assert.equal(seen.filter((r) => r.method === "POST").length, 0);
	} finally {
		await h.close();
	}
});

test("phone writes: a body that does not end in time closes the request; nothing reaches the server", async () => {
	const seen: Seen[] = [];
	const h = await harness({ upstream: folderUpstream(0, seen), writeBodyTimeoutMs: 200 });
	try {
		const token = await pairedToken(h);
		const outcome = await new Promise<string>((resolve) => {
			const req = require("node:https").request(`${h.base}/api/graph/sources`, {
				method: "POST",
				rejectUnauthorized: false,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": "100" },
			}, (r: http.IncomingMessage) => { r.resume(); resolve(`status ${r.statusCode}`); });
			req.on("error", () => resolve("closed"));
			req.write('{"action":"create-folder"');
			// The rest of the body never comes.
		});
		assert.equal(outcome, "closed");
		assert.equal(seen.length, 0);
	} finally {
		await h.close();
	}
});
