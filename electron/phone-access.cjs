"use strict";

/**
 * Phone access (mobile fork). A second listener that lets a paired phone use
 * this desktop app's server while the desktop window stays open.
 *
 * What it is:
 *  - An HTTPS gateway on a fixed port. It listens on all interfaces, but it
 *    keeps a connection only from Tailscale or from a local network that the
 *    user trusts (connectionAllowed). No plain HTTP listener. The certificate is self-signed
 *    (phone-access-tls.cjs); the phone pins its public key, which it gets
 *    from the pairing QR code, and sends nothing to a server that fails it.
 *  - Each request must carry a device token from QR pairing.
 *  - Only an allowlist of chat/graph routes passes. Keys, subscriptions,
 *    providers, prompts and settings writes stay desktop-only. The folder
 *    writes pass only through the checks of PHONE_WRITES.
 *  - Allowed requests stream to the loopback server with the desktop
 *    capability header added here. The server code is unchanged.
 *
 * What it is not: a public-internet host. Use Tailscale outside the home
 * network.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { loadOrCreateCertificate } = require("./phone-access-tls.cjs");

const STORE_VERSION = 1;
const DEFAULT_PORT = 47821;
const PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 26 * 1024 * 1024;
/** Wrong codes that one address can send against one pairing code. After
 * this many, that address cannot pair with this code (429). The code stays
 * valid for other devices. */
const FAILED_PAIR_LIMIT = 10;
const LAST_SEEN_SAVE_MS = 60 * 1000;
/** A device token that is not used for this time expires: the gateway
 * removes the device, and the phone gets 401 ("pair again"). */
const TOKEN_IDLE_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
const DESKTOP_HEADER = "x-orbitutor-desktop";
/** 3: the user allows each new phone on the Mac. The pair request answers
 * 202 with a pairing id, and the phone polls GET /phone/v1/pair/<id> until
 * the Mac answers (like the OAuth device flow, RFC 8628).
 * 2: HTTPS with the SPKI pin in the pairing payload. 1: plain HTTP.
 * A paired phone needs no change: ping and the routes are the same as in 2. */
const PROTOCOL = 3;
/** The longest time the Mac asks "Allow this phone?" before it refuses. */
const PAIR_CONFIRM_MS = 60 * 1000;
/** The poll interval that the gateway tells the phone to use. */
const PAIR_POLL_MS = 2 * 1000;
/** No poll for this time: the phone left. The prompt closes, and the
 * pairing ends. Long enough for a short network change or an app switch. */
const PAIR_GONE_MS = 20 * 1000;
/** After the answer, the phone has this time to collect the result. */
const PAIR_RESULT_KEEP_MS = 60 * 1000;
const PAIRING_ID = /^[A-Za-z0-9_-]{43}$/;

/** Method + path allowlist. Anything not listed is refused with 403. */
const ROUTES = [
	{ methods: ["POST"], pattern: /^\/api\/chat$/ },
	{ methods: ["GET", "POST"], pattern: /^\/api\/chats$/ },
	{ methods: ["GET", "PUT"], pattern: /^\/api\/chats\/[^/]+$/ },
	{ methods: ["GET"], pattern: /^\/api\/chats\/[^/]+\/(stream|markdown)$/ },
	{ methods: ["POST"], pattern: /^\/api\/chats\/[^/]+\/(dismiss|steer|artifact-ui)$/ },
	// Issue 19 (D-017): a learner photo under a figure. Read only; the
	// route itself reads only the session's own snapshots.
	{ methods: ["GET"], pattern: /^\/api\/chats\/[^/]+\/images\/[a-f0-9]{64}$/ },
	{ methods: ["PUT"], pattern: /^\/api\/chats\/[^/]+\/settings$/ },
	{ methods: ["GET"], pattern: /^\/api\/events$/ },
	{ methods: ["GET"], pattern: /^\/api\/activity$/ },
	{ methods: ["POST"], pattern: /^\/api\/activity\/abort$/ },
	{ methods: ["GET"], pattern: /^\/api\/jobs$/ },
	{ methods: ["GET"], pattern: /^\/api\/models$/ },
	{ methods: ["GET"], pattern: /^\/api\/settings$/ },
	{ methods: ["GET"], pattern: /^\/api\/graph(\/(status|sources|costs))?$/ },
	{ methods: ["GET"], pattern: /^\/api\/stt\/token$/ },
];

/** Folder ids and names: at most this many characters. */
const MAX_FOLDER_TEXT = 200;
/** The gateway refuses a new folder when the Mac already has this many. */
const MAX_FOLDERS = 500;
/** A checked write must send its whole body in this time. */
const WRITE_BODY_TIMEOUT_MS = 10 * 1000;
/** The longest time one checked write holds the queue. */
const WRITE_HOLD_MS = 30 * 1000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** The keys of each folder action (fork src/core/source-organization.ts). */
const FOLDER_ACTION_KEYS = {
	"create-folder": ["action", "name", "parentId"],
	"rename-folder": ["action", "id", "name"],
	"rename-source": ["action", "id", "name"],
	move: ["action", "kind", "id", "parentId"],
	"delete-folder": ["action", "id"],
};

const isText = (value) => typeof value === "string" && value.length <= MAX_FOLDER_TEXT && !CONTROL_CHARS.test(value);

/** The error for a folder action that the gateway refuses, or null. The
 * server checks the meaning (the folder exists, no cycle, empty delete);
 * this checks the shape and the sizes. */
function checkFolderAction(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return "The folder change is not valid.";
	const keys = Object.hasOwn(FOLDER_ACTION_KEYS, body.action) ? FOLDER_ACTION_KEYS[body.action] : null;
	if (!keys) return "The folder change is not valid.";
	const given = Object.keys(body);
	if (given.length !== keys.length || !keys.every((key) => Object.hasOwn(body, key))) return "The folder change is not valid.";
	if ("id" in body && !(isText(body.id) && body.id.length > 0)) return "The folder change is not valid.";
	if ("parentId" in body && body.parentId !== null && !(isText(body.parentId) && body.parentId.length > 0)) return "The folder change is not valid.";
	if ("kind" in body && body.kind !== "source" && body.kind !== "folder") return "The folder change is not valid.";
	if ("name" in body) {
		if (typeof body.name !== "string" || !body.name.trim()) return "Enter a name.";
		if (!isText(body.name.trim()) || CONTROL_CHARS.test(body.name)) return `Use a name of at most ${MAX_FOLDER_TEXT} characters, on one line.`;
	}
	return null;
}

/**
 * The only writes that a phone can send with a body that the gateway checks.
 * To add, change or remove a phone write, change this table only. The
 * gateway reads the body (at most `maxBytes`), parses it as JSON, calls
 * `check` and `limit`, and sends the checked body to the server. Audit:
 * orbitutor-mobile docs/TRANSPORT-SECURITY.md "Gateway writes" (D-015).
 */
const PHONE_WRITES = [
	{
		method: "POST",
		pattern: /^\/api\/graph\/sources$/,
		maxBytes: 4 * 1024,
		check: checkFolderAction,
		/** Reads the folder list only before a new folder. The gateway runs
		 * the writes of this entry one at a time, so two new folders at the
		 * same time cannot both pass the count. */
		limit: async (body, readJSON) => {
			if (body.action !== "create-folder") return null;
			const directory = await readJSON("/api/graph/sources");
			const folders = directory?.organization?.folders;
			if (!Array.isArray(folders)) throw new Error("the folder list is not valid");
			return folders.length >= MAX_FOLDERS ? { status: 409, error: `This computer has the most folders it can keep (${MAX_FOLDERS}). Delete a folder first.`, code: "folder-limit" } : null;
		},
	},
];

/** A path that is safe to match: decoded one time (a decode failure
 * refuses it), then no "..", "//", "\" or control character. The route
 * patterns match the raw path, and the server decodes it again. */
function safePath(pathname) {
	if (typeof pathname !== "string") return false;
	let decoded;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return false;
	}
	return ![pathname, decoded].some((p) => p.includes("..") || p.includes("//") || p.includes("\\") || CONTROL_CHARS.test(p));
}

function phoneWriteFor(method, pathname) {
	if (!safePath(pathname)) return null;
	return PHONE_WRITES.find((write) => write.method === method && write.pattern.test(pathname)) ?? null;
}

function phoneRouteAllowed(method, pathname) {
	if (!safePath(pathname)) return false;
	return ROUTES.some((route) => route.pattern.test(pathname) && route.methods.includes(method)) || phoneWriteFor(method, pathname) !== null;
}

const hashToken = (token) => crypto.createHash("sha256").update(token, "utf8").digest("hex");
const randomToken = (bytes) => crypto.randomBytes(bytes).toString("base64url");

function safeEqualHex(a, b) {
	const left = Buffer.from(a, "hex");
	const right = Buffer.from(b, "hex");
	return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function emptyState() {
	return { version: STORE_VERSION, enabled: false, port: DEFAULT_PORT, devices: [], trustedNetworks: [] };
}

// ─── Networks ──────────────────────────────────────────────────────────────

/** The Tailscale range (CGNAT). Only the user's own devices have it. */
const TAILSCALE_NETWORK = "100.64.0.0/10";
/** The interface that Tailscale makes on macOS, Windows and Linux. */
const TAILSCALE_INTERFACE = /^(?:utun\d+|Tailscale|tailscale\d+)$/;

/** "::ffff:1.2.3.4" (IPv4 in IPv6) as "1.2.3.4"; other text stays the same. */
const plainAddress = (address) => (typeof address === "string" && address.startsWith("::ffff:") && address.includes(".") ? address.slice(7) : (address ?? ""));

/** An IPv4 address as an unsigned 32-bit number, or null. */
function ipv4Number(address) {
	const parts = typeof address === "string" ? address.split(".") : [];
	if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return null;
	return parts.reduce((n, part) => n * 256 + Number(part), 0);
}

const prefixMask = (prefix) => (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);
const ipv4Text = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

/** "a.b.c.d/n" with the host bits zero, as {base, prefix}, or null. */
function parseNetwork(cidr) {
	const match = typeof cidr === "string" ? /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(cidr) : null;
	if (!match) return null;
	const base = ipv4Number(match[1]);
	const prefix = Number(match[2]);
	if (base === null || prefix > 32 || ((base & prefixMask(prefix)) >>> 0) !== base) return null;
	return { base, prefix };
}

function inNetwork(address, cidr) {
	const network = parseNetwork(cidr);
	const n = ipv4Number(plainAddress(address));
	return network !== null && n !== null && ((n & prefixMask(network.prefix)) >>> 0) === network.base;
}

/** The network ("a.b.c.d/n") of an interface entry, or null when the
 * netmask is not known or not valid. */
function networkOf(entry) {
	const n = ipv4Number(entry.address);
	if (n === null) return null;
	let prefix = null;
	if (typeof entry.cidr === "string" && /\/\d{1,2}$/.test(entry.cidr)) prefix = Number(entry.cidr.split("/")[1]);
	else if (typeof entry.netmask === "string") {
		const mask = ipv4Number(entry.netmask);
		if (mask !== null) {
			const bits = mask.toString(2).padStart(32, "0");
			if (/^1*0*$/.test(bits)) prefix = bits.indexOf("0") === -1 ? 32 : bits.indexOf("0");
		}
	}
	if (prefix === null || prefix > 32) return null;
	return `${ipv4Text((n & prefixMask(prefix)) >>> 0)}/${prefix}`;
}

/** The private ranges (RFC 1918). A trusted network must be in one. */
const PRIVATE_NETWORKS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
/** The widest network that the user can trust (a /16: 65,536 addresses). */
const MIN_TRUSTED_PREFIX = 16;

/** True for a network that the user can trust: private, and /16 or smaller.
 * A carrier-NAT range (100.64.0.0/10) or a public range never passes. */
function trustableNetwork(cidr) {
	const network = parseNetwork(cidr);
	if (!network || network.prefix < MIN_TRUSTED_PREFIX) return false;
	return PRIVATE_NETWORKS.some((range) => inNetwork(ipv4Text(network.base), range) && network.prefix >= parseNetwork(range).prefix);
}

const isLoopback = (address) => address === "::1" || inNetwork(address, "127.0.0.0/8");

/**
 * Keep a connection only when:
 *  - it is this Mac itself (loopback to loopback), or
 *  - it came to a Tailscale address of this Mac from a Tailscale address, or
 *  - it came to a local address of this Mac whose network the user trusts,
 *    from an address in that network.
 * @param {{localAddress?: string, remoteAddress?: string}} socket
 * @param {{addresses: ReturnType<typeof reachableAddresses>, trustedNetworks: {cidr: string}[], allowLoopback?: boolean}} context
 */
function connectionAllowed(socket, { addresses, trustedNetworks, allowLoopback = true }) {
	const local = plainAddress(socket.localAddress);
	const remote = plainAddress(socket.remoteAddress);
	if (!local || !remote) return false;
	if (isLoopback(local)) return allowLoopback && isLoopback(remote);
	const mine = addresses.find((a) => a.address === local);
	if (!mine || !mine.network) return false;
	if (mine.kind === "tailscale") return inNetwork(remote, TAILSCALE_NETWORK);
	return trustableNetwork(mine.network) && trustedNetworks.some((n) => n.cidr === mine.network) && inNetwork(remote, mine.network);
}

/** File store: {version, enabled, port, devices:[{id,name,tokenHash,createdAt,lastSeenAt}],
 * trustedNetworks:[{cidr,trustedAt}]}.
 * Token hashes only, never tokens. Atomic temp-file rename, mode 0600. */
function createPhoneAccessStore(file) {
	function read() {
		let raw;
		try {
			raw = fs.readFileSync(file, "utf8");
		} catch (err) {
			if (err.code === "ENOENT") return emptyState();
			throw err;
		}
		const parsed = JSON.parse(raw);
		if (parsed.version > STORE_VERSION) throw new Error(`phone-access.json version ${parsed.version} is newer than this app`);
		return {
			...emptyState(),
			...parsed,
			devices: Array.isArray(parsed.devices) ? parsed.devices.filter((d) => d && typeof d.id === "string" && typeof d.tokenHash === "string") : [],
			trustedNetworks: Array.isArray(parsed.trustedNetworks) ? parsed.trustedNetworks.filter((n) => n && typeof n === "object" && trustableNetwork(n.cidr)) : [],
		};
	}
	function write(state) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify({ ...state, version: STORE_VERSION }, null, "\t"), { mode: 0o600 });
		fs.renameSync(tmp, file);
	}
	function update(change) {
		const next = change(read());
		write(next);
		return next;
	}
	return { read, write, update };
}

/** IPv4 addresses of this computer, with their network. Tailscale: an
 * address in 100.64.0.0/10 on a TAILSCALE_INTERFACE. The same range on a
 * Wi-Fi interface is carrier NAT: a local network. */
function reachableAddresses(interfaces = os.networkInterfaces()) {
	const out = [];
	for (const [name, list] of Object.entries(interfaces)) {
		for (const entry of list ?? []) {
			if (entry.internal || (entry.family !== "IPv4" && entry.family !== 4)) continue;
			const tailscale = TAILSCALE_INTERFACE.test(name) && inNetwork(entry.address, TAILSCALE_NETWORK);
			out.push({ address: entry.address, interface: name, kind: tailscale ? "tailscale" : "lan", network: tailscale ? TAILSCALE_NETWORK : networkOf(entry) });
		}
	}
	return out.sort((x, y) => (x.kind === y.kind ? 0 : x.kind === "tailscale" ? -1 : 1));
}

function sendJSON(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(text) });
	res.end(text);
}

/** @param {boolean} [destroyOnOverflow] false: pause the request instead, so
 * the caller can answer 413 first and then close the connection. */
function readJSONBody(req, limit = 64 * 1024, destroyOnOverflow = true) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		let over = false;
		req.on("data", (chunk) => {
			if (over) return;
			size += chunk.length;
			if (size > limit) {
				over = true;
				reject(Object.assign(new Error("body too large"), { status: 413 }));
				if (destroyOnOverflow) req.destroy();
				else req.pause();
				return;
			}
			chunks.push(chunk);
		});
		let ended = false;
		// A destroyed request (a timeout, a lost phone) sends no "end".
		req.on("close", () => {
			if (!ended && !over) reject(Object.assign(new Error("request closed"), { status: 400 }));
		});
		req.on("end", () => {
			ended = true;
			try {
				resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
			} catch {
				reject(Object.assign(new Error("invalid JSON"), { status: 400 }));
			}
		});
		req.on("error", reject);
	});
}

/** Request headers forwarded to the loopback server. Everything else
 * (cookies, origin, the phone token, forwarded-for) is dropped. */
const FORWARD_HEADERS = ["accept", "content-type", "content-length", "last-event-id", "accept-language"];
/** Response headers that must not pass through a proxy. */
const HOP_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-authenticate", "proxy-authorization", "te", "trailer", "set-cookie"]);

/**
 * @param {object} options
 * @param {ReturnType<typeof createPhoneAccessStore>} options.store
 * @param {() => {url: string, secret?: string}} options.target loopback server URL + desktop secret
 * @param {string} options.tlsDir folder for the gateway key and certificate (userData)
 * @param {{name?: string, version?: string}} [options.info]
 * @param {(line: string) => void} [options.log]
 * @param {() => number} [options.now]
 * @param {(device: {id: string, name: string}) => void} [options.onPaired] called after a phone pairs
 * @param {(info: {address: string}) => void} [options.onPairingBlocked] called when one address sent too many wrong codes
 * @param {() => ReturnType<typeof os.networkInterfaces>} [options.networkInterfaces] the network interfaces (tests replace it)
 * @param {number} [options.writeBodyTimeoutMs] the time a checked write has to send its body (tests make it short)
 * @param {(device: {name: string, address: string}, signal: AbortSignal) => Promise<boolean>} [options.confirmPairing]
 *   asks the user to allow a phone that sent the right code. No function: no phone is allowed.
 *   The signal aborts when the phone stops polling, the time ends or the gateway stops: close the prompt.
 * @param {number} [options.confirmTimeoutMs] the time the user has to answer (tests make it short)
 * @param {number} [options.pairGoneMs] no poll for this time ends a pairing (tests make it short)
 * @param {number} [options.pairResultKeepMs] the time an answer waits for its poll (tests make it short)
 * @param {(info: {name: string, reason: "denied" | "timeout" | "left" | "error"}) => void} [options.onPairingRefused]
 *   called when a phone with the right code did not get a token
 * @param {boolean | (() => boolean)} [options.allowLoopback] false: refuse this Mac itself too (tests use it to show the refusal)
 */
function createPhoneGateway({ store, target, tlsDir, info = {}, log = () => {}, now = () => Date.now(), onPaired = () => {}, onPairingBlocked = () => {}, networkInterfaces = () => os.networkInterfaces(), writeBodyTimeoutMs = WRITE_BODY_TIMEOUT_MS, allowLoopback = true, confirmPairing = async () => false, confirmTimeoutMs = PAIR_CONFIRM_MS, pairGoneMs = PAIR_GONE_MS, pairResultKeepMs = PAIR_RESULT_KEEP_MS, onPairingRefused = () => {} }) {
	let server = null; // the TCP listener (connection check)
	// Pairings that wait for the user or for the phone's next poll, by the
	// sha256 of the pairing id (the id itself is a secret, like a code).
	const pendings = new Map();
	let httpsServer = null; // gets only the allowed connections
	let certificate = null; // {key, cert, pin}, loaded by start()
	// The active one-use code. `failures` counts wrong codes for each remote
	// address against THIS code only: a device on the network can block only
	// itself, never the code for other devices (a new code starts at zero).
	// `tailscale`: the last payload for this code had a Tailscale address.
	let pairing = null; // {codeHash, expiresAt, failures: Map<address, count>, tailscale?}
	const lastSeenSaved = new Map();
	const sockets = new Set();
	// Open proxied requests by device id, so a revoke closes them at once.
	const activeByDevice = new Map(); // deviceId -> Set<{res, upstream}>
	// The checked writes run one at a time (check, limit, server answer), so
	// a limit cannot be passed by two writes at the same time.
	let writeQueue = Promise.resolve();

	function startPairing() {
		const code = randomToken(18);
		pairing = { codeHash: hashToken(code), expiresAt: now() + PAIRING_TTL_MS, failures: new Map() };
		return { code, expiresAt: pairing.expiresAt };
	}

	function cancelPairing() {
		pairing = null;
	}

	/** The addresses of this Mac now (Tailscale first). `allowed`: the
	 * gateway keeps a connection to it (Tailscale, or a trusted network). */
	function addresses() {
		const trusted = store.read().trustedNetworks;
		return reachableAddresses(networkInterfaces()).map((a) => {
			const trustable = a.kind === "lan" && trustableNetwork(a.network);
			return { ...a, trustable, allowed: a.kind === "tailscale" || (trustable && trusted.some((n) => n.cidr === a.network)) };
		});
	}

	// Remote addresses already logged as refused, so a scan writes one line each.
	const refusedLogged = new Set();
	/** False for a connection from outside Tailscale and the trusted networks. */
	function socketAllowed(socket) {
		try {
			return connectionAllowed(socket, { addresses: reachableAddresses(networkInterfaces()), trustedNetworks: store.read().trustedNetworks, allowLoopback: typeof allowLoopback === "function" ? allowLoopback() : allowLoopback });
		} catch (err) {
			log(`phone access: connection check failed: ${err.message}`);
			return false;
		}
	}
	function refuseSocket(socket) {
		const who = plainAddress(socket.remoteAddress) || "an unknown address";
		if (!refusedLogged.has(who)) {
			if (refusedLogged.size >= 256) refusedLogged.clear();
			refusedLogged.add(who);
			log(`phone access: refused a connection from ${who} (not Tailscale or a trusted network)`);
		}
		socket.destroy();
	}

	/** Close the open connections that are not allowed any more (after the
	 * user forgets a trusted network). */
	function recheckConnections() {
		for (const socket of sockets) {
			if (!socketAllowed(socket)) {
				sockets.delete(socket);
				refuseSocket(socket);
			}
		}
	}

	/** The pairing payload (QR code and "Copy pairing text"). Needs a started gateway (the pin). */
	function pairingPayload(code, port = store.read().port) {
		if (!certificate) throw new Error("phone access: start the gateway before pairing");
		const list = addresses().filter((a) => a.allowed);
		// The phone knows only the addresses in this payload. Keep a note of
		// whether a Tailscale address was one of them, for the device record.
		if (pairing) pairing.tailscale = list.some((a) => a.kind === "tailscale");
		const urls = list.map((a) => `https://${a.address}:${port}`);
		return JSON.stringify({ lh: PROTOCOL, name: info.name ?? os.hostname(), urls, pin: certificate.pin, code });
	}

	/** Load the certificate, or make one. A new key has a new pin: the
	 * paired phones cannot connect any more, so they must pair again. */
	function loadCertificate() {
		if (typeof tlsDir !== "string" || !tlsDir) throw new Error("phone access: tlsDir is missing");
		const loaded = loadOrCreateCertificate(tlsDir, { log });
		if (loaded.created) {
			const before = store.read().devices.length;
			if (before > 0) {
				store.update((state) => ({ ...state, devices: [] }));
				log(`phone access: new certificate; removed ${before} paired phone(s), which must pair again`);
			}
		}
		certificate = { key: loaded.key, cert: loaded.cert, pin: loaded.pin };
	}

	/** True when the device was not used for TOKEN_IDLE_EXPIRY_MS. A device
	 * with no valid date counts as expired. */
	function expired(device, t = now()) {
		const last = Date.parse(device.lastSeenAt ?? device.createdAt ?? "");
		return !Number.isFinite(last) || t - last > TOKEN_IDLE_EXPIRY_MS;
	}

	/** Remove the expired devices. Returns the devices that stay. */
	function pruneExpired() {
		const t = now();
		const state = store.read();
		const gone = state.devices.filter((d) => expired(d, t));
		if (gone.length === 0) return state.devices;
		for (const device of gone) revoke(device.id, "expired");
		return store.read().devices;
	}

	function authenticate(req) {
		const header = req.headers.authorization ?? "";
		const match = /^Bearer ([A-Za-z0-9_-]{20,})$/.exec(header);
		if (!match) return null;
		const hash = hashToken(match[1]);
		const device = store.read().devices.find((d) => safeEqualHex(d.tokenHash, hash));
		if (!device) return null;
		if (expired(device)) {
			revoke(device.id, "expired");
			return null;
		}
		const last = lastSeenSaved.get(device.id) ?? 0;
		if (now() - last > LAST_SEEN_SAVE_MS) {
			lastSeenSaved.set(device.id, now());
			try {
				store.update((state) => ({ ...state, devices: state.devices.map((d) => (d.id === device.id ? { ...d, lastSeenAt: new Date(now()).toISOString() } : d)) }));
			} catch (err) {
				log(`phone access: lastSeen save failed: ${err.message}`);
			}
		}
		return device;
	}

	async function handlePair(req, res) {
		const t = now();
		let body;
		try {
			body = await readJSONBody(req);
		} catch (err) {
			return sendJSON(res, err.status ?? 400, { error: err.message });
		}
		const code = typeof body.code === "string" ? body.code : "";
		const address = plainAddress(req.socket?.remoteAddress);
		const active = pairing && t <= pairing.expiresAt ? pairing : null;
		// A blocked address is refused also with the right code.
		if (active && (active.failures.get(address) ?? 0) >= FAILED_PAIR_LIMIT) {
			return sendJSON(res, 429, { error: "Too many wrong pairing codes came from this device. Show a new QR code on the computer." });
		}
		const valid = active && code.length > 0 && safeEqualHex(active.codeHash, hashToken(code));
		if (!valid) {
			if (active) {
				const failures = (active.failures.get(address) ?? 0) + 1;
				active.failures.set(address, failures);
				if (failures === FAILED_PAIR_LIMIT) {
					log(`phone access: ${address} sent too many wrong pairing codes; it cannot pair with this code`);
					try {
						onPairingBlocked({ address });
					} catch (err) {
						log(`phone access: onPairingBlocked failed: ${err.message}`);
					}
				}
			}
			return sendJSON(res, 401, { error: "The pairing code is not valid or has expired. Show a new QR code on the computer." });
		}
		const offeredTailscale = pairing.tailscale;
		pairing = null; // one use: spent also when the user does not allow the phone
		const rawName = typeof body.deviceName === "string" ? body.deviceName.replace(new RegExp(CONTROL_CHARS.source, "g"), " ").trim() : "";
		const name = rawName ? rawName.slice(0, 80) : "Phone";
		const pairingId = randomToken(32);
		startAsking(hashToken(pairingId), { name, address, offeredTailscale });
		sendJSON(res, 202, { status: "pending", pairingId, pollAfterMs: PAIR_POLL_MS, expiresInMs: confirmTimeoutMs, protocol: PROTOCOL });
	}

	/** Ask the user to allow a phone, and keep the pairing for the polls.
	 * Status: "pending", then "allowed", "denied", "timeout" or "error". A
	 * pairing with no poll for pairGoneMs ends as "left". */
	function startAsking(key, device) {
		const controller = new AbortController();
		const pending = { ...device, status: "pending", controller, goneTimer: null, keepTimer: null };
		pendings.set(key, pending);
		const end = (reason) => {
			if (pending.status !== "pending") return;
			pending.status = reason;
			controller.abort();
			if (reason === "allowed") return keep();
			refuse(reason);
			if (reason === "left") return drop();
			keep();
		};
		// The result waits for one poll; no poll in time: the phone left.
		const keep = () => {
			clearTimeout(pending.goneTimer);
			pending.keepTimer = setTimeout(() => {
				if (pending.status === "allowed") refuse("left");
				drop();
			}, pairResultKeepMs);
			pending.keepTimer.unref?.();
		};
		const drop = () => {
			clearTimeout(pending.goneTimer);
			clearTimeout(pending.keepTimer);
			if (pendings.get(key) === pending) pendings.delete(key);
		};
		const refuse = (reason) => {
			log(`phone access: did not pair ${device.name} (${device.address}): ${reason}`);
			try {
				onPairingRefused({ name: device.name, reason });
			} catch (err) {
				log(`phone access: onPairingRefused failed: ${err.message}`);
			}
		};
		pending.end = end;
		pending.drop = drop;
		pending.touch = () => {
			if (pending.status !== "pending") return;
			clearTimeout(pending.goneTimer);
			pending.goneTimer = setTimeout(() => end("left"), pairGoneMs);
			pending.goneTimer.unref?.();
		};
		pending.touch();
		const timeout = setTimeout(() => end("timeout"), confirmTimeoutMs);
		timeout.unref?.();
		controller.signal.addEventListener("abort", () => clearTimeout(timeout));
		Promise.resolve()
			.then(() => confirmPairing({ name: device.name, address: device.address }, controller.signal))
			.then(
				(answer) => end(answer === true ? "allowed" : "denied"),
				(err) => {
					if (pending.status === "pending") log(`phone access: the Allow prompt failed: ${err.message ?? err}`);
					end("error");
				},
			);
	}

	/** GET /phone/v1/pair/<id>: the phone asks for the result of its pairing. */
	function handlePairPoll(res, pairingId) {
		const unknown = () => sendJSON(res, 404, { error: "This pairing is not known or has ended. Show a new QR code on the computer." });
		if (!PAIRING_ID.test(pairingId)) return unknown();
		const key = hashToken(pairingId);
		const pending = pendings.get(key);
		if (!pending) return unknown();
		if (pending.status === "pending") {
			pending.touch();
			return sendJSON(res, 202, { status: "pending", pollAfterMs: PAIR_POLL_MS });
		}
		pending.drop(); // one answer for each pairing
		if (pending.status === "denied") return sendJSON(res, 403, { error: "The computer did not allow this phone. Show a new QR code on the computer to try again." });
		if (pending.status === "timeout") return sendJSON(res, 408, { error: "No one allowed this phone on the computer in time. Show a new QR code on the computer, and then try again." });
		if (pending.status === "error") return sendJSON(res, 500, { error: "The computer could not ask you to allow this phone. Show a new QR code on the computer, and then try again." });
		if (pending.status !== "allowed") return unknown();

		// Allowed: the token exists only from now, and only this answer carries it.
		const token = randomToken(32);
		const pairedAt = new Date(now()).toISOString();
		const device = {
			id: `dev_${randomToken(9)}`,
			name: pending.name,
			tokenHash: hashToken(token),
			createdAt: pairedAt,
			lastSeenAt: pairedAt,
			// false: the phone got no Tailscale address, so it can connect only
			// on the local network. Absent: not known (no payload was made).
			...(typeof pending.offeredTailscale === "boolean" ? { tailscale: pending.offeredTailscale } : {}),
		};
		store.update((state) => ({ ...state, devices: [...state.devices, device] }));
		log(`phone access: paired ${device.id} (${device.name})`);
		try {
			onPaired({ id: device.id, name: device.name });
		} catch (err) {
			log(`phone access: onPaired failed: ${err.message}`);
		}
		sendJSON(res, 200, { status: "paired", token, deviceId: device.id, protocol: PROTOCOL, server: { name: info.name ?? os.hostname(), version: info.version ?? null } });
	}

	// Upstream requests that the gateway closes on purpose (the phone went
	// away, a body was too large, a revoke). Node reports such a close as
	// "socket hang up", which is not a failure, so it is not logged.
	const closedOnPurpose = new WeakSet();
	function closeUpstream(upstream) {
		closedOnPurpose.add(upstream);
		upstream.destroy();
	}

	function track(deviceId, entry) {
		let set = activeByDevice.get(deviceId);
		if (!set) activeByDevice.set(deviceId, (set = new Set()));
		set.add(entry);
		return () => {
			set.delete(entry);
			if (set.size === 0 && activeByDevice.get(deviceId) === set) activeByDevice.delete(deviceId);
		};
	}

	/** GET a JSON answer from the loopback server (for a write's `limit`). */
	function readUpstreamJSON(pathname) {
		const { url: base, secret } = target();
		const upstreamURL = new URL(pathname, base);
		const headers = { accept: "application/json", host: upstreamURL.host };
		if (secret) headers[DESKTOP_HEADER] = secret;
		return new Promise((resolve, reject) => {
			const request = http.get(upstreamURL, { headers }, (upRes) => {
				const chunks = [];
				upRes.on("data", (chunk) => chunks.push(chunk));
				upRes.on("end", () => {
					if ((upRes.statusCode ?? 500) >= 400) return reject(new Error(`upstream ${upRes.statusCode}`));
					try {
						resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
					} catch {
						reject(new Error("upstream answer is not JSON"));
					}
				});
				upRes.on("error", reject);
			});
			request.on("error", reject);
		});
	}

	/** A write from PHONE_WRITES: read and check the body here, then send
	 * the checked body. A refused body never reaches the server. */
	async function handleWrite(req, res, url, device, write) {
		// A refusal before the read answers first, then closes: the body is never read.
		const refuse = (status, error) => {
			res.setHeader("Connection", "close");
			res.on("finish", () => req.destroy());
			return sendJSON(res, status, { error });
		};
		const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
		if (type !== "application/json") return refuse(415, "The request must be JSON.");
		if (Number(req.headers["content-length"] ?? 0) > write.maxBytes) return refuse(413, "Request body too large.");
		let body;
		let timedOut = false;
		const slow = setTimeout(() => {
			timedOut = true;
			req.destroy();
		}, writeBodyTimeoutMs);
		try {
			body = await readJSONBody(req, write.maxBytes, false);
		} catch (err) {
			if (timedOut) return res.destroy();
			return err.status === 413 ? refuse(413, "Request body too large.") : sendJSON(res, 400, { error: "The request must be JSON." });
		}
		finally {
			clearTimeout(slow);
		}
		const problem = write.check(body);
		if (problem) return sendJSON(res, 400, { error: problem });
		const turn = writeQueue.then(() => runWrite(req, res, url, device, write, body));
		writeQueue = turn.catch(() => {});
		return turn;
	}

	/** One checked write, in the queue: the limit, then the server, until the answer ends. */
	async function runWrite(req, res, url, device, write, body) {
		if (res.destroyed) return;
		let refusal;
		try {
			refusal = await write.limit(body, readUpstreamJSON);
		} catch (err) {
			log(`phone access: write limit check failed: ${err.message}`);
			return sendJSON(res, 502, { error: "The OrbiTutor server is not reachable." });
		}
		if (refusal) return sendJSON(res, refusal.status, { error: refusal.error, code: refusal.code });
		// The phone can be removed while its write waits: check it again.
		if (!store.read().devices.some((d) => d.id === device.id)) return sendJSON(res, 401, { error: "This phone is not paired, or its pairing was removed." });
		// The next write waits for this answer, but never more than WRITE_HOLD_MS.
		await new Promise((resolve) => {
			const hold = setTimeout(resolve, WRITE_HOLD_MS);
			res.once("close", () => {
				clearTimeout(hold);
				resolve();
			});
			proxy(req, res, url, device, Buffer.from(JSON.stringify(body), "utf8"));
		});
	}

	/** @param {Buffer} [body] a body that the gateway already read and checked */
	function proxy(req, res, url, device, body) {
		const { url: base, secret } = target();
		const upstreamURL = new URL(url.pathname + url.search, base);
		const headers = {};
		for (const name of FORWARD_HEADERS) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
		if (body) {
			headers["content-type"] = "application/json";
			headers["content-length"] = String(body.length);
		}
		const declared = Number(req.headers["content-length"] ?? 0);
		if (!body && declared > MAX_BODY_BYTES) return sendJSON(res, 413, { error: "Request body too large." });
		if (secret) headers[DESKTOP_HEADER] = secret;
		headers.host = upstreamURL.host;
		const upstream = http.request(upstreamURL, { method: req.method, headers }, (upRes) => {
			const out = {};
			for (const [name, value] of Object.entries(upRes.headers)) if (!HOP_HEADERS.has(name.toLowerCase())) out[name] = value;
			res.writeHead(upRes.statusCode ?? 502, out);
			// SSE: send each chunk at once.
			res.flushHeaders?.();
			upRes.pipe(res);
		});
		upstream.on("error", (err) => {
			if (closedOnPurpose.has(upstream)) return;
			log(`phone access: upstream error ${err.message}`);
			if (!res.headersSent) sendJSON(res, 502, { error: "The OrbiTutor server is not reachable." });
			else res.destroy();
		});
		const untrack = track(device.id, { res, upstream });
		// A phone that disconnects detaches its view, like a closed browser tab.
		res.on("close", () => {
			untrack();
			if (!res.writableFinished) closeUpstream(upstream);
		});
		if (body) {
			upstream.end(body);
			return;
		}
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				closeUpstream(upstream);
				if (!res.headersSent) sendJSON(res, 413, { error: "Request body too large." });
				req.destroy();
			}
		});
		req.pipe(upstream);
	}

	async function handle(req, res) {
		let url;
		try {
			url = new URL(req.url ?? "/", "http://phone.invalid");
		} catch {
			return sendJSON(res, 400, { error: "Bad request." });
		}
		if (url.pathname === "/phone/v1/pair" && req.method === "POST") return handlePair(req, res);
		if (url.pathname.startsWith("/phone/v1/pair/") && req.method === "GET") return handlePairPoll(res, url.pathname.slice("/phone/v1/pair/".length));
		const device = authenticate(req);
		if (!device) return sendJSON(res, 401, { error: "This phone is not paired, or its pairing was removed." });
		if (url.pathname === "/phone/v1/ping" && req.method === "GET") {
			return sendJSON(res, 200, { ok: true, protocol: PROTOCOL, deviceId: device.id, server: { name: info.name ?? os.hostname(), version: info.version ?? null } });
		}
		if (!phoneRouteAllowed(req.method ?? "GET", url.pathname)) return sendJSON(res, 403, { error: "This action is available only on the desktop." });
		const write = phoneWriteFor(req.method ?? "GET", url.pathname);
		if (write) return handleWrite(req, res, url, device, write);
		proxy(req, res, url, device);
	}

	function start({ host = "0.0.0.0", port } = {}) {
		if (server) return Promise.resolve(server.address());
		const listenPort = port ?? store.read().port ?? DEFAULT_PORT;
		try {
			loadCertificate();
			pruneExpired();
		} catch (err) {
			return Promise.reject(err);
		}
		return new Promise((resolve, reject) => {
			const tlsServer = https.createServer({ key: certificate.key, cert: certificate.cert, minVersion: "TLSv1.2" }, (req, res) => {
				handle(req, res).catch((err) => {
					log(`phone access: ${err.stack ?? err}`);
					if (!res.headersSent) sendJSON(res, 500, { error: "Internal error." });
				});
			});
			tlsServer.on("tlsClientError", (err) => log(`phone access: TLS handshake failed: ${err.code ?? err.message}`));
			// A plain TCP listener checks each connection first. Only an
			// allowed connection reaches the HTTPS server: any other gets no
			// handshake and no answer.
			const srv = net.createServer((socket) => {
				if (!socketAllowed(socket)) return refuseSocket(socket);
				sockets.add(socket);
				socket.on("close", () => sockets.delete(socket));
				tlsServer.emit("connection", socket);
			});
			srv.once("error", reject);
			srv.listen(listenPort, host, () => {
				server = srv;
				httpsServer = tlsServer;
				log(`phone access: listening (HTTPS) on ${host}:${srv.address().port}`);
				resolve(srv.address());
			});
		});
	}

	function stop() {
		pairing = null;
		// Close the open prompts: no phone pairs with a stopped gateway.
		for (const pending of [...pendings.values()]) {
			pending.end("left");
			pending.drop();
		}
		refusedLogged.clear();
		if (!server) return Promise.resolve();
		const srv = server;
		const tlsServer = httpsServer;
		server = null;
		httpsServer = null;
		for (const socket of sockets) socket.destroy();
		tlsServer?.close();
		return new Promise((resolve) => srv.close(() => resolve()));
	}

	/** @param {"removed" | "expired"} [reason] */
	function revoke(deviceId, reason = "removed") {
		store.update((state) => ({ ...state, devices: state.devices.filter((d) => d.id !== deviceId) }));
		// Close what the device still has open (event and turn streams), on
		// both sides. Its token already fails every new request.
		const open = activeByDevice.get(deviceId);
		activeByDevice.delete(deviceId);
		for (const { res, upstream } of open ?? []) {
			closeUpstream(upstream);
			res.destroy();
		}
		lastSeenSaved.delete(deviceId);
		const what = reason === "expired" ? `removed ${deviceId}: its token expired (not used for ${TOKEN_IDLE_EXPIRY_MS / 86400000} days)` : `revoked ${deviceId}`;
		log(`phone access: ${what}${open?.size ? ` and closed ${open.size} open request(s)` : ""}`);
	}

	return { start, stop, startPairing, cancelPairing, pairingPayload, addresses, revoke, devices: pruneExpired, recheckConnections, running: () => server !== null, address: () => server?.address() ?? null, pin: () => certificate?.pin ?? null };
}

module.exports = {
	createPhoneAccessStore,
	createPhoneGateway,
	connectionAllowed,
	trustableNetwork,
	phoneRouteAllowed,
	phoneWriteFor,
	checkFolderAction,
	reachableAddresses,
	MAX_FOLDERS,
	MAX_FOLDER_TEXT,
	hashToken,
	DEFAULT_PORT,
	PAIRING_TTL_MS,
	PAIR_CONFIRM_MS,
	PAIR_POLL_MS,
	TOKEN_IDLE_EXPIRY_MS,
	PROTOCOL,
};
