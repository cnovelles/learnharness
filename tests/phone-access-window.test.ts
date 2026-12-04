/**
 * Phone Access window IPC (electron/phone-access-window.cjs) with a fake
 * Electron: only the window's own webContents can call it, the pairing QR
 * and the copied pairing text carry the same one-use payload, and the
 * window page never receives a device token or the pairing code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pinnedFetch } from "./helpers/pinned-fetch.ts";
import { pairAndPoll } from "./helpers/phone-pair.ts";

const require = createRequire(import.meta.url);
const { createPhoneAccess } = require("../electron/phone-access-window.cjs");

const LAN_ONLY = () => ({ en0: [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", internal: false }] });
const WITH_TAILSCALE = () => ({ ...LAN_ONLY(), utun4: [{ address: "100.101.102.103", netmask: "255.255.255.255", family: "IPv4", internal: false }] });

function fakeElectron() {
	const handlers = new Map<string, (event: any, ...args: any[]) => any>();
	const sent: any[] = [];
	let clipboardText = "";
	const windows: any[] = [];
	// The Allow prompt: the test sets the answer (0 Allow, 1 Don't Allow).
	const dialogs: any[] = [];
	let dialogAnswer: number | "wait" = 0;
	class BrowserWindow {
		webContents = { send: (channel: string, value: unknown) => sent.push({ channel, value }), on: () => {}, setWindowOpenHandler: () => {} };
		listeners = new Map<string, () => void>();
		destroyed = false;
		constructor(public options: any) {
			windows.push(this);
		}
		on(name: string, fn: () => void) {
			this.listeners.set(name, fn);
		}
		isDestroyed() {
			return this.destroyed;
		}
		focus() {}
		loadFile() {
			return Promise.resolve();
		}
		close() {
			this.destroyed = true;
			this.listeners.get("closed")?.();
		}
	}
	return {
		electron: {
			BrowserWindow,
			ipcMain: { handle: (channel: string, fn: any) => handlers.set(channel, fn) },
			shell: { openExternal: async () => {} },
			clipboard: { writeText: (t: string) => (clipboardText = t), readText: () => clipboardText, clear: () => (clipboardText = "") },
			dialog: {
				showMessageBox: (parent: any, options: any) => {
					dialogs.push({ parent, options });
					if (dialogAnswer === "wait") {
						return new Promise((resolve) => options.signal?.addEventListener("abort", () => resolve({ response: options.cancelId })));
					}
					return Promise.resolve({ response: dialogAnswer });
				},
			},
		},
		dialogs,
		answer: (value: number | "wait") => (dialogAnswer = value),
		setClipboard: (t: string) => (clipboardText = t),
		invoke: (channel: string, sender: unknown, ...args: unknown[]) => handlers.get(channel)!({ sender }, ...args),
		clipboard: () => clipboardText,
		windows,
		sent,
	};
}

function setup(options: { platform?: string; networkInterfaces?: () => Record<string, any[]>; addressCheckMs?: number; schedule?: (fn: () => void, ms: number) => unknown } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-phone-win-"));
	const fake = fakeElectron();
	const access = createPhoneAccess({
		electron: fake.electron,
		file: path.join(dir, "phone-access.json"),
		tlsDir: path.join(dir, "tls"),
		target: () => ({ url: "http://127.0.0.1:1" }),
		info: { name: "Test Mac", version: "test" },
		log: () => {},
		networkInterfaces: WITH_TAILSCALE,
		...options,
	});
	// Port 0: never collide with a running app.
	access.store.update((s: any) => ({ ...s, port: 0 }));
	access.openWindow();
	const win = fake.windows[0];
	// The phone side: pinned to the gateway certificate (known once it runs).
	let client: ReturnType<typeof pinnedFetch> | null = null;
	const phone = (url: string, init?: RequestInit) => (client ??= pinnedFetch(access.gateway.pin()))(url, init);
	const stop = access.stop;
	access.stop = async () => {
		await client?.close();
		await stop();
	};
	return { fake, access, win, phone, call: (channel: string, ...args: unknown[]) => fake.invoke(channel, win.webContents, ...args) };
}

test("the device list leaves out a device that was not used for 30 days", async () => {
	const { call, access } = setup();
	const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
	const fresh = new Date().toISOString();
	access.store.update((s: any) => ({ ...s, devices: [
		{ id: "dev_old", name: "Old", tokenHash: "aa", createdAt: old, lastSeenAt: old },
		{ id: "dev_new", name: "New", tokenHash: "bb", createdAt: old, lastSeenAt: fresh },
	] }));
	const state = await call("lh:phone:state");
	assert.deepEqual(state.devices.map((d: any) => [d.id, d.lastSeenAt]), [["dev_new", fresh]]);
	assert.equal(state.expiryDays, 30);
	await access.stop();
});

test("calls from another webContents are refused", async () => {
	const { fake, access } = setup();
	const other = { send: () => {} };
	assert.equal(await fake.invoke("lh:phone:state", other), null);
	assert.equal(await fake.invoke("lh:phone:set-enabled", other, true), null);
	assert.equal(await fake.invoke("lh:phone:pair", other), null);
	assert.equal(await fake.invoke("lh:phone:copy-pairing", other), null);
	assert.equal(access.gateway.running(), false);
});

test("pairing needs the gateway on; copy needs a shown code", async () => {
	const { call, access } = setup();
	assert.deepEqual(await call("lh:phone:pair"), { error: "Turn on phone access first." });
	assert.deepEqual(await call("lh:phone:copy-pairing"), { error: "Show a new QR code first." });
	await call("lh:phone:set-enabled", true);
	assert.equal(access.gateway.running(), true);
	await access.stop();
});

test("copied pairing text is the QR payload; the window page gets neither the code nor a token", async () => {
	const { call, fake, access, phone } = setup();
	const state = await call("lh:phone:set-enabled", true);
	assert.equal(state.running, true);
	const shown = await call("lh:phone:pair");
	assert.match(shown.svg, /^<svg/);
	assert.equal(JSON.stringify(shown).includes("code"), false, "the window result holds no code field");

	assert.deepEqual(await call("lh:phone:copy-pairing"), { ok: true });
	const payload = JSON.parse(fake.clipboard());
	assert.equal(payload.lh, 3);
	assert.equal(payload.name, "Test Mac");
	assert.deepEqual(payload.urls, shown.urls);
	assert.equal(payload.pin, access.gateway.pin(), "the QR payload carries the certificate pin");
	assert.equal(typeof payload.code, "string");

	// The copied code pairs exactly once through the real gateway.
	const port = access.gateway.address().port;
	const pair = (code: string) => pairAndPoll(phone, `https://127.0.0.1:${port}`, { code, deviceName: "Sim" });
	assert.equal((await pair(payload.code)).status, 200);
	assert.equal((await pair(payload.code)).status, 401);

	const after = await call("lh:phone:state");
	assert.equal(after.devices.length, 1);
	assert.deepEqual(Object.keys(after.devices[0]).sort(), ["createdAt", "id", "lastSeenAt", "name", "tailscale"], "no token hash reaches the page");
	await access.stop();
});

test("cancel and window close forget the copied payload", async () => {
	const { call, win, access } = setup();
	await call("lh:phone:set-enabled", true);
	await call("lh:phone:pair");
	await call("lh:phone:cancel-pair");
	assert.deepEqual(await call("lh:phone:copy-pairing"), { error: "Show a new QR code first." });
	await call("lh:phone:pair");
	win.close();
	access.openWindow();
	await access.stop();
});

test("revoke removes the device and pushes the new state to the window", async () => {
	const { call, fake, access, phone } = setup();
	await call("lh:phone:set-enabled", true);
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	const { code } = JSON.parse(fake.clipboard());
	const port = access.gateway.address().port;
	const res = await pairAndPoll(phone, `https://127.0.0.1:${port}`, { code });
	const { deviceId, token } = await res.json();
	const state = await call("lh:phone:revoke", deviceId);
	assert.deepEqual(state.devices, []);
	assert.ok(fake.sent.some((m) => m.channel === "lh:phone:changed" && m.value.devices.length === 0));
	const ping = await phone(`https://127.0.0.1:${port}/phone/v1/ping`, { headers: { authorization: `Bearer ${token}` } });
	assert.equal(ping.status, 401);
	await access.stop();
});

test("a phone that pairs makes the window drop the spent code and list the device", async () => {
	const { call, fake, access, phone } = setup();
	await call("lh:phone:set-enabled", true);
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	const { code } = JSON.parse(fake.clipboard());
	fake.sent.length = 0;
	const port = access.gateway.address().port;
	const res = await pairAndPoll(phone, `https://127.0.0.1:${port}`, { code, deviceName: "Test iPhone" });
	assert.equal(res.status, 200);
	assert.deepEqual(fake.sent.find((m) => m.channel === "lh:phone:paired")?.value, { name: "Test iPhone" });
	const changed = fake.sent.find((m) => m.channel === "lh:phone:changed");
	assert.deepEqual(changed?.value.devices.map((d: any) => d.name), ["Test iPhone"]);
	assert.deepEqual(await call("lh:phone:copy-pairing"), { error: "Show a new QR code first." }, "the spent payload is gone");
	await access.stop();
});

test("an address blocked for wrong codes is shown in the window; the QR code stays valid", async () => {
	const { call, fake, access, phone } = setup();
	await call("lh:phone:set-enabled", true);
	await call("lh:phone:pair");
	fake.sent.length = 0;
	const port = access.gateway.address().port;
	for (let i = 0; i < 10; i++) {
		await pairAndPoll(phone, `https://127.0.0.1:${port}`, { code: `wrong-${i}` });
	}
	assert.deepEqual(fake.sent.filter((m) => m.channel === "lh:phone:pair-blocked").map((m) => m.value), [{ address: "127.0.0.1" }]);
	assert.ok(!fake.sent.some((m) => m.channel === "lh:phone:pair-cancelled"));
	assert.deepEqual(await call("lh:phone:copy-pairing"), { ok: true }, "the code is still valid for other devices");
	await access.stop();
});


test("the state says if the Mac has a Tailscale address, and each device says if it got one", async () => {
	let interfaces: () => Record<string, any[]> = LAN_ONLY;
	const { call, fake, access, phone } = setup({ networkInterfaces: () => interfaces() });
	await call("lh:phone:set-enabled", true);
	await call("lh:phone:trust-network", "192.168.1.0/24");
	assert.equal((await call("lh:phone:state")).tailscale, false);

	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	const { code } = JSON.parse(fake.clipboard());
	const port = access.gateway.address().port;
	const res = await pairAndPoll(phone, `https://127.0.0.1:${port}`, { code, deviceName: "Home phone" });
	assert.equal(res.status, 200);

	interfaces = WITH_TAILSCALE;
	const state = await call("lh:phone:state");
	assert.equal(state.tailscale, true);
	assert.deepEqual(state.devices.map((d: any) => [d.name, d.tailscale]), [["Home phone", false]]);
	assert.equal(state.devices[0].tokenHash, undefined, "the window never gets the token hash");
	await access.stop();
});

test("the open window gets a new state when the addresses change", async () => {
	let interfaces: () => Record<string, any[]> = LAN_ONLY;
	const { call, fake, access, win } = setup({ networkInterfaces: () => interfaces(), addressCheckMs: 10 });
	await call("lh:phone:set-enabled", true);
	fake.sent.length = 0;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(fake.sent.filter((m) => m.channel === "lh:phone:changed").length, 0, "no push while nothing changes");

	interfaces = WITH_TAILSCALE;
	await new Promise((r) => setTimeout(r, 40));
	const pushes = fake.sent.filter((m) => m.channel === "lh:phone:changed");
	assert.equal(pushes.length, 1, "one push for one change");
	assert.equal(pushes[0].value.tailscale, true);

	win.close();
	interfaces = LAN_ONLY;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(fake.sent.filter((m) => m.channel === "lh:phone:changed").length, 1, "no checks after the window closes");
	await access.stop();
});

test("trust and forget a local network; only a network of this Mac now can be trusted", async () => {
	const { call, fake, access } = setup();
	await call("lh:phone:set-enabled", true);
	let state = await call("lh:phone:state");
	assert.deepEqual(state.addresses.map((a: any) => [a.address, a.kind, a.network, a.allowed, a.trustable]), [
		["100.101.102.103", "tailscale", "100.64.0.0/10", true, false],
		["192.168.1.20", "lan", "192.168.1.0/24", false, true],
	]);
	assert.deepEqual(state.trustedNetworks, []);

	fake.sent.length = 0;
	state = await call("lh:phone:trust-network", "192.168.1.0/24");
	assert.deepEqual(state.addresses.map((a: any) => a.allowed), [true, true]);
	assert.deepEqual(state.trustedNetworks.map((n: any) => n.cidr), ["192.168.1.0/24"]);
	assert.ok(fake.sent.some((m) => m.channel === "lh:phone:changed"));
	assert.deepEqual(access.store.read().trustedNetworks.map((n: any) => n.cidr), ["192.168.1.0/24"]);
	await call("lh:phone:trust-network", "192.168.1.0/24");
	assert.equal(access.store.read().trustedNetworks.length, 1, "no second entry");

	for (const bad of ["10.0.0.0/8", "100.64.0.0/10", "0.0.0.0/0", "nonsense", ""]) {
		assert.deepEqual(await call("lh:phone:trust-network", bad), { error: "This computer is not connected to that network now." }, bad);
	}
	assert.equal(await call("lh:phone:trust-network", 42), null);

	state = await call("lh:phone:forget-network", "192.168.1.0/24");
	assert.deepEqual(state.trustedNetworks, []);
	assert.deepEqual(state.addresses.map((a: any) => a.allowed), [true, false]);
	assert.equal(await fake.invoke("lh:phone:trust-network", { send: () => {} }, "192.168.1.0/24"), null, "another webContents cannot trust a network");
	await access.stop();
});

test("only Windows shows the firewall help", async () => {
	for (const [platform, windows] of [["win32", true], ["darwin", false], ["linux", false]] as const) {
		const { call, access } = setup({ platform });
		assert.equal((await call("lh:phone:state")).windows, windows, platform);
		await access.stop();
	}
	const page = fs.readFileSync(new URL("../electron/phone-access.html", import.meta.url), "utf8");
	assert.match(page, /id="firewall"[^>]* hidden>/);
	assert.doesNotMatch(page, /\bMac\b/, "the window is the same on Windows and Linux");
});

test("pairing needs an address that a phone can use", async () => {
	const { call, access } = setup({ networkInterfaces: LAN_ONLY });
	await call("lh:phone:set-enabled", true);
	assert.deepEqual(await call("lh:phone:pair"), { error: "No address here lets a phone connect. Turn on Tailscale on this computer, or trust this network." });
	assert.deepEqual(await call("lh:phone:copy-pairing"), { error: "Show a new QR code first." });
	await call("lh:phone:trust-network", "192.168.1.0/24");
	const shown = await call("lh:phone:pair");
	assert.deepEqual(shown.urls.map((u: string) => new URL(u).hostname), ["192.168.1.20"]);
	await access.stop();
});

// ─── Item 5: the Allow prompt and the clipboard ──────────────────────────

const pairWith = (phone: any, port: number, code: string, deviceName = "Test iPhone") =>
	pairAndPoll(phone, `https://127.0.0.1:${port}`, { code, deviceName });

test("a phone with the right code pairs only after Allow in a sheet on the Phone Access window", async () => {
	const { call, fake, access, phone, win } = setup();
	await call("lh:phone:set-enabled", true);
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	const { code } = JSON.parse(fake.clipboard());
	const res = await pairWith(phone, access.gateway.address().port, code);
	assert.equal(res.status, 200);
	assert.equal(fake.dialogs.length, 1);
	const { parent, options } = fake.dialogs[0];
	assert.equal(parent, win, "a sheet on the Phone Access window");
	assert.deepEqual(options.buttons, ["Allow", "Don't Allow"]);
	assert.equal(options.defaultId, 1, "Return does not allow");
	assert.equal(options.cancelId, 1);
	assert.equal(options.message, "Allow “Test iPhone” to use OrbiTutor on this computer?");
	assert.match(options.detail, /127\.0\.0\.1/);
	assert.ok(options.signal instanceof AbortSignal);
	await access.stop();
});

test("Don't Allow: no device, the window gets the refusal, and the clipboard is cleared", async () => {
	const { call, fake, access, phone } = setup();
	fake.answer(1);
	await call("lh:phone:set-enabled", true);
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	const { code } = JSON.parse(fake.clipboard());
	fake.sent.length = 0;
	const res = await pairWith(phone, access.gateway.address().port, code);
	assert.equal(res.status, 403);
	assert.deepEqual(access.store.read().devices, []);
	assert.deepEqual(fake.sent.filter((m) => m.channel === "lh:phone:pair-refused").map((m) => m.value), [{ name: "Test iPhone", reason: "denied" }]);
	assert.equal(fake.clipboard(), "", "the spent pairing text is gone from the clipboard");
	assert.deepEqual(await call("lh:phone:copy-pairing"), { error: "Show a new QR code first." });
	await access.stop();
});

test("the window closes while the Mac asks: the prompt closes and no device is added", async () => {
	const { call, fake, access, phone, win } = setup();
	fake.answer("wait");
	await call("lh:phone:set-enabled", true);
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	const { code } = JSON.parse(fake.clipboard());
	const answer = pairWith(phone, access.gateway.address().port, code).catch(() => null);
	while (!fake.dialogs.length) await new Promise((r) => setTimeout(r, 5));
	win.close();
	const res = await answer;
	assert.equal(res?.status, 403);
	assert.equal(fake.dialogs[0].options.signal.aborted, true);
	assert.deepEqual(access.store.read().devices, []);
	await access.stop();
});

test("pairing clears the copied pairing text from the clipboard when pairing ends", async () => {
	const scheduled: Array<{ fn: () => void; ms: number }> = [];
	const { call, fake, access, phone, win } = setup({ schedule: (fn, ms) => scheduled.push({ fn, ms }) });
	await call("lh:phone:set-enabled", true);
	const port = access.gateway.address().port;

	// Paired.
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	assert.equal((await pairWith(phone, port, JSON.parse(fake.clipboard()).code)).status, 200);
	assert.equal(fake.clipboard(), "", "cleared after the pairing");

	// Cancelled.
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	await call("lh:phone:cancel-pair");
	assert.equal(fake.clipboard(), "", "cleared after cancel");

	// A new code replaces the old one.
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	const first = fake.clipboard();
	await call("lh:phone:pair");
	assert.equal(fake.clipboard(), "", "the old code leaves the clipboard");
	assert.notEqual(first, "");

	// Expired: the timer clears it.
	await call("lh:phone:copy-pairing");
	assert.notEqual(fake.clipboard(), "");
	const expiry = scheduled.at(-1)!;
	assert.ok(expiry.ms > 0 && expiry.ms <= 5 * 60 * 1000);
	expiry.fn();
	assert.equal(fake.clipboard(), "", "cleared when the code expires");

	// The user copied something else: the Mac leaves it.
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	fake.setClipboard("my own text");
	await call("lh:phone:cancel-pair");
	assert.equal(fake.clipboard(), "my own text");

	// Window closed.
	await call("lh:phone:pair");
	await call("lh:phone:copy-pairing");
	win.close();
	assert.equal(fake.clipboard(), "", "cleared when the window closes");
	await access.stop();
});

test("a wide or public local network cannot be trusted from the window", async () => {
	const { call, access } = setup({ networkInterfaces: () => ({ en0: [{ address: "10.1.2.3", netmask: "255.0.0.0", family: "IPv4", internal: false }] }) });
	await call("lh:phone:set-enabled", true);
	const state = await call("lh:phone:state");
	assert.deepEqual(state.addresses.map((a: any) => [a.network, a.trustable]), [["10.0.0.0/8", false]]);
	assert.deepEqual(await call("lh:phone:trust-network", "10.0.0.0/8"), { error: "This network is too large or not private, so it cannot be trusted. Use Tailscale." });
	assert.deepEqual(access.store.read().trustedNetworks, []);
	await access.stop();
});
