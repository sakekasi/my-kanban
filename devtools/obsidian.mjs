#!/usr/bin/env node
// Drive a sandboxed, headless Obsidian with this plugin loaded in dev-vault/.
// Made for Claude (or anyone) working in a container with no screen.
//
//   node devtools/obsidian.mjs start [--mobile] [--version 1.9.14]
//   node devtools/obsidian.mjs shot [out.png] [--selector .css]
//   node devtools/obsidian.mjs open "Note name.md"
//   node devtools/obsidian.mjs cmd <command-id>     (list ids with: commands [filter])
//   node devtools/obsidian.mjs eval "app.vault.getName()"   (runs in Obsidian's window; `app` is there)
//   node devtools/obsidian.mjs click ".css-selector" | type "text" | press Mod+Enter
//   node devtools/obsidian.mjs reload               (rebuild, copy, re-enable plugin)
//   node devtools/obsidian.mjs logs [--process]      (console output since start)
//   node devtools/obsidian.mjs mobile [off]          (phone-sized window + Obsidian's mobile UI)
//   node devtools/obsidian.mjs size 1280x800 | status | stop
//
// start launches Obsidian in the background, under Xvfb when there is no display,
// with a fresh copy of dev-vault/ so the committed vault is never modified.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const stateDir = path.join(root, ".obsidian-dev");
const stateFile = path.join(stateDir, "state.json");
const logFile = path.join(stateDir, "obsidian.log");
const config = JSON.parse(fs.readFileSync(path.join(here, "config.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, config.pluginDir ?? ".", "manifest.json"), "utf8"));
const port = Number(process.env.OBSIDIAN_CDP_PORT ?? 9222);

const [command = "help", ...rest] = process.argv.slice(2);
const flag = (name) => {
	const i = rest.indexOf(`--${name}`);
	if (i === -1) return undefined;
	const value = rest[i + 1];
	rest.splice(i, value && !value.startsWith("--") ? 2 : 1);
	return value && !value.startsWith("--") ? value : true;
};

const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : null);
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

// The DevTools endpoint is local; never send it through an HTTP(S) proxy.
for (const key of ["NO_PROXY", "no_proxy"]) {
	process.env[key] = [process.env[key], "127.0.0.1", "localhost"].filter(Boolean).join(",");
}

async function connect() {
	const { chromium } = await import("playwright-core");
	const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
	const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools"));
	if (!page) throw new Error("Obsidian window not found. Is it running? Try: start");
	return { browser, page };
}

async function evaluate(expression) {
	const { browser, page } = await connect();
	try {
		return await page.evaluate(`(async () => { return (${expression}); })()`);
	} finally {
		await browser.close();
	}
}

function build() {
	if (!config.build) return;
	console.log(`$ ${config.build}`);
	const result = spawnSync(config.build, { cwd: root, shell: true, stdio: "inherit" });
	if (result.status !== 0) process.exit(result.status ?? 1);
}

// Copy the built files (following symlinks such as main.js -> build/main.js).
function copyPluginFiles(target) {
	fs.mkdirSync(target, { recursive: true });
	for (const file of ["main.js", "manifest.json", "styles.css"]) {
		const source = path.join(root, config.pluginDir ?? ".", file);
		const destination = path.join(target, file);
		fs.rmSync(destination, { force: true });
		if (fs.existsSync(source)) fs.copyFileSync(source, destination);
	}
	return target;
}

async function waitForObsidian(timeoutMs = 90_000) {
	const deadline = Date.now() + timeoutMs;
	let lastError;
	while (Date.now() < deadline) {
		try {
			const ready = await evaluate(
				`typeof app !== "undefined" && app.workspace.layoutReady && !!app.plugins.plugins[${JSON.stringify(manifest.id)}]`,
			);
			if (ready) return;
		} catch (error) {
			lastError = error;
		}
		await new Promise((r) => setTimeout(r, 1000));
	}
	throw new Error(`Obsidian didn't become ready with ${manifest.id} loaded: ${lastError?.message ?? "timeout"}. See ${logFile}`);
}

const desktopSize = [1280, 800];
const phoneSize = [390, 844];

async function resize([width, height]) {
	await evaluate(`(() => { require("@electron/remote").getCurrentWindow().setContentSize(${width}, ${height}); return true; })()`);
}

// emulateMobile reloads the workspace, so wait for it to settle before returning.
async function setMobile(on) {
	await evaluate(`(() => { app.emulateMobile(${on}); return true; })()`);
	await new Promise((r) => setTimeout(r, 1500));
	await waitForObsidian();
	await evaluate(captureConsole);
}

async function start() {
	const existing = readState();
	if (existing && alive(existing.pid)) {
		console.log(`Already running (pid ${existing.pid}). Use reload, or stop first.`);
		return;
	}
	const mobile = flag("mobile");
	const appVersion = flag("version") ?? config.appVersion ?? "latest";
	if (!flag("no-build")) build();
	fs.mkdirSync(stateDir, { recursive: true });

	const { default: ObsidianLauncher } = await import("obsidian-launcher");
	const launcher = new ObsidianLauncher({ cacheDir: process.env.OBSIDIAN_CACHE ?? path.join(root, ".obsidian-cache") });

	let display = process.env.DISPLAY;
	let xvfb;
	if (!display && process.platform === "linux") {
		display = ":99";
		xvfb = spawn("Xvfb", [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
			detached: true,
			stdio: "ignore",
		});
		xvfb.unref();
		await new Promise((r) => setTimeout(r, 500));
	}

	const out = fs.openSync(logFile, "w");
	const args = [`--remote-debugging-port=${port}`];
	if (process.platform === "linux") args.push("--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage");
	const { proc, vault } = await launcher.launch({
		appVersion,
		installerVersion: config.installerVersion ?? "latest",
		vault: path.join(root, config.vault ?? "dev-vault"),
		copy: true,
		plugins: [copyPluginFiles(path.join(stateDir, "plugin")), ...(config.extraPlugins ?? [])],
		args,
		spawnOptions: { detached: true, stdio: ["ignore", out, out], env: { ...process.env, DISPLAY: display } },
	});
	proc.unref();
	fs.writeFileSync(stateFile, JSON.stringify({ pid: proc.pid, xvfbPid: xvfb?.pid, vault, port, appVersion }, null, 2));
	console.log(`Obsidian ${appVersion} starting (pid ${proc.pid}), vault copy at ${vault}`);
	await waitForObsidian();
	await evaluate(captureConsole);
	await evaluate(`(() => { app.workspace.getLeaf(); return true; })()`);
	await resize(mobile ? phoneSize : desktopSize);
	if (mobile) await setMobile(true);
	if (config.openOnStart) await evaluate(`app.workspace.openLinkText(${JSON.stringify(config.openOnStart)}, "")`);
	console.log(`Ready: ${manifest.id} is loaded${mobile ? " (mobile emulation on)" : ""}.`);
}

function stop() {
	const state = readState();
	if (!state) return console.log("Not running.");
	for (const pid of [state.pid, state.xvfbPid].filter(Boolean)) {
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			try {
				process.kill(pid, "SIGTERM");
			} catch {}
		}
	}
	fs.rmSync(stateFile, { force: true });
	console.log("Stopped.");
}

async function shot() {
	const out = path.resolve(rest[0] ?? path.join(stateDir, "screenshot.png"));
	const selector = flag("selector");
	const { browser, page } = await connect();
	try {
		await page.waitForTimeout(Number(flag("wait") ?? 300));
		if (selector) await page.locator(selector).first().screenshot({ path: out });
		else await page.screenshot({ path: out });
	} finally {
		await browser.close();
	}
	console.log(out);
}

async function reload() {
	const state = readState();
	if (!state) throw new Error("Not running. Use start.");
	build();
	copyPluginFiles(path.join(state.vault, ".obsidian", "plugins", manifest.id));
	const id = JSON.stringify(manifest.id);
	await evaluate(`(async () => { await app.plugins.disablePlugin(${id}); await app.plugins.enablePlugin(${id}); return true; })()`);
	console.log(`Reloaded ${manifest.id}.`);
}

// Keep the renderer's console output so `logs` can show plugin errors.
const captureConsole = `(() => {
	if (window.__devLogs) return true;
	window.__devLogs = [];
	for (const level of ["log", "info", "warn", "error"]) {
		const original = console[level].bind(console);
		console[level] = (...args) => {
			try {
				const text = args.map((a) => {
					if (a instanceof Error) return a.stack ?? String(a);
					if (a && typeof a === "object") {
						try { return JSON.stringify(a); } catch { return Object.prototype.toString.call(a); }
					}
					return String(a);
				});
				window.__devLogs.push(level + ": " + text.join(" "));
				if (window.__devLogs.length > 500) window.__devLogs.shift();
			} catch {}
			original(...args);
		};
	}
	window.addEventListener("error", (e) => window.__devLogs.push("uncaught: " + (e.error?.stack ?? e.message)));
	window.addEventListener("unhandledrejection", (e) => window.__devLogs.push("unhandled rejection: " + (e.reason?.stack ?? e.reason)));
	return true;
})()`;

const print = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));

switch (command) {
	case "start":
		await start();
		break;
	case "stop":
		stop();
		break;
	case "status": {
		const state = readState();
		print(state && alive(state.pid) ? { running: true, ...state } : { running: false });
		break;
	}
	case "shot":
	case "screenshot":
		await shot();
		break;
	case "eval":
		print(await evaluate(rest.join(" ")));
		break;
	case "cmd": {
		const ok = await evaluate(`app.commands.executeCommandById(${JSON.stringify(rest[0])})`);
		print(ok ? `Ran ${rest[0]}` : `No such command or it isn't available here: ${rest[0]}`);
		break;
	}
	case "commands":
		print(
			await evaluate(
				`Object.keys(app.commands.commands).filter((id) => id.includes(${JSON.stringify(rest[0] ?? manifest.id)}))`,
			),
		);
		break;
	case "open":
		await evaluate(`app.workspace.openLinkText(${JSON.stringify(rest.join(" "))}, "", false).then(() => true)`);
		print(`Opened ${rest.join(" ")}`);
		break;
	case "mobile":
		await resize(rest[0] === "off" ? desktopSize : phoneSize);
		await setMobile(rest[0] !== "off");
		print(`Mobile emulation ${rest[0] === "off" ? "off" : "on"}`);
		break;
	case "size": {
		const [width, height] = (rest[0] ?? "").split("x").map(Number);
		if (!width || !height) throw new Error("Usage: size 1280x800");
		await resize([width, height]);
		print(`Window is ${width}x${height}`);
		break;
	}
	case "click":
	case "type":
	case "press": {
		const { browser, page } = await connect();
		try {
			if (command === "click") await page.locator(rest.join(" ")).first().click();
			if (command === "type") await page.keyboard.type(rest.join(" "));
			if (command === "press") await page.keyboard.press(rest[0]);
		} finally {
			await browser.close();
		}
		print(`${command} ${rest.join(" ")}`);
		break;
	}
	case "reload":
		await reload();
		break;
	case "logs":
		if (rest[0] === "--process") process.stdout.write(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "");
		else print(await evaluate(`(window.__devLogs ?? []).join("\\n")`));
		break;
	default:
		console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 20).join("\n"));
}
