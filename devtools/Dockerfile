# A container where Claude (or you) can build this plugin, run its tests, and
# drive a headless Obsidian against dev-vault/.
#
#   docker build -t obsidian-plugin-dev devtools
#   docker run --rm -it -v "$PWD":/workspace -e ANTHROPIC_API_KEY obsidian-plugin-dev
#
# The repo is mounted, not copied, so edits made inside land in your checkout.
FROM ubuntu:24.04

ARG NODE_VERSION=24.24.0
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
		ca-certificates curl git xz-utils python3 sudo \
		xvfb xauth libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libxss1 libxtst6 libsecret-1-0 \
		libatk-bridge2.0-0t64 libdrm2 libxkbcommon0 fonts-liberation fonts-inter fonts-noto-color-emoji \
	&& rm -rf /var/lib/apt/lists/*

RUN arch="$(dpkg --print-architecture | sed 's/amd64/x64/')" \
	&& curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" \
		| tar -xJ -C /usr/local --strip-components=1 \
	&& npm install -g pnpm@latest @anthropic-ai/claude-code \
	&& npm cache clean --force

# Work as a regular user: Claude Code refuses some modes as root, and files you
# create in the mounted repo stay yours.
RUN userdel -r ubuntu 2>/dev/null || true \
	&& useradd -m -u 1000 -s /bin/bash dev \
	&& echo "dev ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/dev
USER dev
WORKDIR /workspace

# Install dependencies (skipped when already there), then open a shell.
# Run `claude` from that shell to start Claude Code.
CMD ["bash", "-c", "bash devtools/setup.sh && exec bash"]
