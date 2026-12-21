#!/usr/bin/env bash
# Get a fresh machine or container ready to build this plugin and run it in a
# headless Obsidian. Safe to run again: each step is skipped when already done.
# Runs automatically at the start of Claude Code sessions (.claude/settings.json).
set -euo pipefail
cd "$(dirname "$0")/.."

log() { [ "${QUIET:-}" = 1 ] || echo "[setup] $*"; }
[ "${1:-}" = "--quiet" ] && QUIET=1

# System libraries for Electron and a virtual display (Linux only).
if [ "$(uname)" = Linux ] && ! command -v Xvfb >/dev/null 2>&1; then
	if command -v apt-get >/dev/null 2>&1; then
		SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo"
		log "installing Xvfb and Electron libraries"
		$SUDO apt-get update -qq
		DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -qq --no-install-recommends \
			xvfb xauth libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libxss1 libxtst6 libsecret-1-0 \
			libatk-bridge2.0-0t64 libdrm2 libxkbcommon0 fonts-liberation >/dev/null 2>&1 ||
		DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -qq --no-install-recommends \
			xvfb xauth libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxtst6 libsecret-1-0 \
			libatk-bridge2.0-0 libdrm2 libxkbcommon0 fonts-liberation >/dev/null
	else
		echo "[setup] Xvfb is missing and apt-get isn't available; install Xvfb and Electron's libraries yourself." >&2
	fi
fi

# The plugin's own dependencies.
if [ -f pnpm-lock.yaml ]; then
	if ! command -v pnpm >/dev/null 2>&1; then
		log "installing pnpm"
		npm install -g pnpm@latest --silent 2>/dev/null || sudo npm install -g pnpm@latest --silent
	fi
	if [ ! -d node_modules ] || [ pnpm-lock.yaml -nt node_modules/.modules.yaml ]; then
		log "pnpm install"
		pnpm install --frozen-lockfile --config.strict-dep-builds=false --reporter=silent
	fi
elif [ -f package-lock.json ] && [ ! -d node_modules ]; then
	log "npm ci"
	npm ci --silent
fi

# The headless Obsidian driver (devtools/obsidian.mjs).
if [ ! -d devtools/node_modules ] || [ devtools/package-lock.json -nt devtools/node_modules/.package-lock.json ]; then
	log "installing devtools"
	npm ci --prefix devtools --silent --no-audit --no-fund
fi

# Download Obsidian ahead of time so the first `start` is quick.
if [ ! -d .obsidian-cache ]; then
	log "downloading Obsidian"
	npx --prefix devtools obsidian-launcher download --cache .obsidian-cache >/dev/null 2>&1 ||
		log "Obsidian download failed; start will retry it"
fi

log "ready. Try: node devtools/obsidian.mjs start"
