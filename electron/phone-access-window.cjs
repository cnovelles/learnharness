"use strict";

/**
 * Phone access window + IPC (mobile fork). Main process only.
 * The window is a local file page with its own minimal preload. It can turn
 * the gateway on or off, show a one-use pairing QR code and revoke devices.
 * It never receives a device token: tokens go only to the phone, once.
 */

const path = require("node:path");
// Core + SVG renderer only: the package entry also loads pngjs, which the
// packaged shell does not ship (see electron-builder.yml).
const QRCodeCore = require("qrcode/lib/core/qrcode");
const QRCodeSVG = require("qrcode/lib/renderer/svg-tag");

function qrSVG(payload) {
	return QRCodeSVG.render(QRCodeCore.create(payload, { errorCorrectionLevel: "M" }), { margin: 1 });
}
const { createPhoneAccessStore, createPhoneGateway, TOKEN_IDLE_EXPIRY_MS } = require("./phone-access.cjs");

/** How often the open window checks the addresses (Tailscale on or off). */
const ADDRESS_CHECK_MS = 5000;

/** `electron` is injected by main.cjs (its own module objects), so test
 * harnesses that fake Electron also fake this window. */
/** Run `fn` after `ms`. Tests replace it to run the expiry at once. */
function defaultSchedule(fn, ms) {
	const timer = setTimeout(fn, ms);
	timer.unref?.();
	return timer;
}

function createPhoneAccess({ electron, file, tlsDir, target, info, log, networkInterfaces, platform = process.platform, addressCheckMs = ADDRESS_CHECK_MS, schedule = defaultSchedule }) {
	const { BrowserWindow, ipcMain, shell, clipboard, dialog } = electron;
	const store = createPhoneAccessStore(file);
	let win = null;
	// A phone used the code: forget the payload and tell the window, so it
	// hides the spent QR code and lists the new device.
	const onPaired = (device) => {
		forgetPayload();
		if (win && !win.isDestroyed()) win.webContents.send("lh:phone:paired", { name: device.name });
		push();
	};
	// One address sent too many wrong codes. The QR code stays valid for
	// other devices; the window shows a note.
	const onPairingBlocked = ({ address }) => {
		if (win && !win.isDestroyed()) win.webContents.send("lh:phone:pair-blocked", { address });
	};
	// A phone with the right code did not get a token (Don't Allow, no
	// answer in time, the phone left, or the prompt failed).
	const onPairingRefused = ({ name, reason }) => {
		forgetPayload();
		if (win && !win.isDestroyed()) win.webContents.send("lh:phone:pair-refused", { name, reason });
	};
	// The open Allow prompts. The window close aborts them (Don't Allow).
	const prompts = new Set();
	/** Ask the user, in a sheet on the Phone Access window, to allow a phone
	 * that sent the right code. No window: no phone is allowed. */
	async function confirmPairing(device, signal) {
		if (!win || win.isDestroyed()) return false;
		// The code is spent now: the copied text has no use any more.
		forgetPayload();
		const local = new AbortController();
		prompts.add(local);
		try {
			const { response } = await dialog.showMessageBox(win, {
				type: "question",
				buttons: ["Allow", "Don't Allow"],
				defaultId: 1,
				cancelId: 1,
				message: `Allow “${device.name}” to use OrbiTutor on this computer?`,
				detail: `A device at ${device.address} used the pairing code. Allow it only if it is your phone. It can then read and send your chats and read your knowledge graph.`,
				signal: AbortSignal.any([signal, local.signal]),
			});
			return response === 0 && !local.signal.aborted && !signal.aborted;
		} finally {
			prompts.delete(local);
		}
	}
	const gateway = createPhoneGateway({ store, target, tlsDir, info, log, onPaired, onPairingBlocked, onPairingRefused, confirmPairing, networkInterfaces });
	// While the window is open: push a new state when the addresses change.
	let addressTimer = null;
	let lastAddresses = "";
	let lastError = null;
	// The current pairing payload. Only main keeps it: "Copy pairing text"
	// writes it to the clipboard, so the window page never holds the code.
	let currentPayload = null;

	/** Pairing ended (paired, refused, cancelled, replaced, expired, window
	 * closed): forget the payload, and clear the clipboard if it still holds
	 * the payload. Universal Clipboard can copy it to other devices. Text
	 * that the user copied after it stays. */
	function forgetPayload() {
		const payload = currentPayload;
		currentPayload = null;
		if (!payload?.copied) return;
		try {
			if (clipboard.readText() === payload.text) clipboard.clear();
		} catch (err) {
			log(`phone access: clipboard clear failed: ${err.message ?? err}`);
		}
	}

	function snapshot() {
		const state = store.read();
		const addresses = gateway.addresses();
		lastAddresses = JSON.stringify(addresses);
		return {
			enabled: state.enabled,
			running: gateway.running(),
			port: state.port,
			error: lastError,
			windows: platform === "win32",
			addresses: addresses.map((a) => ({ ...a, url: `https://${a.address}:${state.port}` })),
			tailscale: addresses.some((a) => a.kind === "tailscale"),
			trustedNetworks: state.trustedNetworks.map(({ cidr, trustedAt }) => ({ cidr, trustedAt })),
			expiryDays: Math.round(TOKEN_IDLE_EXPIRY_MS / 86400000),
			devices: gateway.devices().map(({ id, name, createdAt, lastSeenAt, tailscale }) => ({ id, name, createdAt, lastSeenAt, tailscale })),
		};
	}

	function push() {
		if (win && !win.isDestroyed()) win.webContents.send("lh:phone:changed", snapshot());
	}

	async function setEnabled(enabled) {
		store.update((state) => ({ ...state, enabled }));
		lastError = null;
		if (enabled) {
			try {
				await gateway.start();
			} catch (err) {
				lastError = err.code === "EADDRINUSE" ? `Port ${store.read().port} is in use by another program.` : String(err.message ?? err);
				log(`phone access: start failed: ${err.message ?? err}`);
			}
		} else {
			await gateway.stop();
		}
		push();
		return snapshot();
	}

	async function startIfEnabled() {
		try {
			if (store.read().enabled) await setEnabled(true);
		} catch (err) {
			lastError = String(err.message ?? err);
			log(`phone access: ${lastError}`);
		}
	}

	const fromWindow = (event) => win && !win.isDestroyed() && event.sender === win.webContents;

	ipcMain.handle("lh:phone:state", (event) => (fromWindow(event) ? snapshot() : null));
	ipcMain.handle("lh:phone:set-enabled", (event, enabled) => (fromWindow(event) ? setEnabled(enabled === true) : null));
	ipcMain.handle("lh:phone:pair", async (event) => {
		if (!fromWindow(event)) return null;
		if (!gateway.running()) return { error: "Turn on phone access first." };
		forgetPayload();
		if (!gateway.addresses().some((a) => a.allowed)) return { error: "No address here lets a phone connect. Turn on Tailscale on this computer, or trust this network." };
		const { code, expiresAt } = gateway.startPairing();
		const payload = gateway.pairingPayload(code);
		currentPayload = { text: payload, expiresAt };
		const svg = qrSVG(payload);
		return { svg, expiresAt, urls: JSON.parse(payload).urls };
	});
	ipcMain.handle("lh:phone:cancel-pair", (event) => {
		if (!fromWindow(event)) return;
		forgetPayload();
		gateway.cancelPairing();
	});
	ipcMain.handle("lh:phone:copy-pairing", (event) => {
		if (!fromWindow(event)) return null;
		if (!currentPayload || Date.now() > currentPayload.expiresAt) return { error: "Show a new QR code first." };
		clipboard.writeText(currentPayload.text);
		const payload = currentPayload;
		payload.copied = true;
		// Clear it when the code expires, if this code is still the current one.
		schedule(() => {
			if (currentPayload === payload) forgetPayload();
		}, Math.max(0, payload.expiresAt - Date.now()));
		return { ok: true };
	});
	// Trust only a local network that this Mac is on now: the page cannot
	// add an arbitrary range.
	ipcMain.handle("lh:phone:trust-network", (event, cidr) => {
		if (!fromWindow(event) || typeof cidr !== "string") return null;
		const current = gateway.addresses().find((a) => a.kind === "lan" && a.network === cidr);
		if (!current) return { error: "This computer is not connected to that network now." };
		if (!current.trustable) return { error: "This network is too large or not private, so it cannot be trusted. Use Tailscale." };
		store.update((state) => (state.trustedNetworks.some((n) => n.cidr === cidr) ? state : { ...state, trustedNetworks: [...state.trustedNetworks, { cidr, trustedAt: new Date().toISOString() }] }));
		log(`phone access: trusted the network ${cidr}`);
		push();
		return snapshot();
	});
	ipcMain.handle("lh:phone:forget-network", (event, cidr) => {
		if (!fromWindow(event) || typeof cidr !== "string") return null;
		store.update((state) => ({ ...state, trustedNetworks: state.trustedNetworks.filter((n) => n.cidr !== cidr) }));
		log(`phone access: forgot the network ${cidr}`);
		gateway.recheckConnections();
		push();
		return snapshot();
	});
	ipcMain.handle("lh:phone:revoke", (event, deviceId) => {
		if (!fromWindow(event) || typeof deviceId !== "string") return null;
		gateway.revoke(deviceId);
		push();
		return snapshot();
	});

	function openWindow() {
		if (win && !win.isDestroyed()) {
			win.focus();
			return;
		}
		win = new BrowserWindow({
			width: 520,
			height: 720,
			title: "Phone Access",
			backgroundColor: "#141414",
			resizable: true,
			autoHideMenuBar: true,
			webPreferences: {
				contextIsolation: true,
				sandbox: true,
				nodeIntegration: false,
				preload: path.join(__dirname, "phone-access-preload.cjs"),
			},
		});
		win.webContents.on("will-navigate", (event) => event.preventDefault());
		win.webContents.setWindowOpenHandler(({ url }) => {
			if (url.startsWith("https://")) void shell.openExternal(url);
			return { action: "deny" };
		});
		addressTimer = setInterval(() => {
			if (JSON.stringify(gateway.addresses()) !== lastAddresses) push();
		}, addressCheckMs);
		addressTimer.unref?.();
		win.on("closed", () => {
			clearInterval(addressTimer);
			addressTimer = null;
			forgetPayload();
			gateway.cancelPairing();
			for (const prompt of prompts) prompt.abort();
			win = null;
		});
		void win.loadFile(path.join(__dirname, "phone-access.html"));
	}

	return { openWindow, startIfEnabled, stop: () => gateway.stop(), gateway, store };
}

module.exports = { createPhoneAccess };
