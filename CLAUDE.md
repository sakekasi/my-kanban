## reference repositories

Refer to these repositories for useful patterns and examples of implementation.

- `../my-tldraw` - obsidian plugin; match its general structure decisions where possible


## Building

`pnpm build` type-checks and writes `main.js`; `pnpm test` runs vitest; `pnpm lint` runs tsc + eslint. The original upstream (mderazon/obsidian-base-board) is no longer on GitHub; this repo is the home of the fork.

## Seeing the plugin run (headless Obsidian)

`devtools/obsidian.mjs` drives a real Obsidian with this plugin loaded, with no screen needed. Use it to check UI changes before calling them done. `devtools/setup.sh` installs everything; it runs automatically at session start (`.claude/settings.json`), or run it by hand.

```sh
node devtools/obsidian.mjs start            # build, then open a fresh copy of dev-vault/ (add --mobile for phone UI)
node devtools/obsidian.mjs open "Note.md"   # open a note from dev-vault/
node devtools/obsidian.mjs commands         # list this plugin's command ids
node devtools/obsidian.mjs cmd <id>         # run a command
node devtools/obsidian.mjs click ".selector" | type "text" | press Mod+P
node devtools/obsidian.mjs eval "app.workspace.getActiveFile()?.path"   # JS in Obsidian's window
node devtools/obsidian.mjs shot /tmp/x.png [--selector .css]           # screenshot, then Read it
node devtools/obsidian.mjs reload           # rebuild and re-enable the plugin after code changes
node devtools/obsidian.mjs mobile [off]     # phone-sized window with Obsidian's mobile UI
node devtools/obsidian.mjs logs             # console output (errors from the plugin show up here)
node devtools/obsidian.mjs stop
```

- `dev-vault/` is the committed sample vault. `start` works on a temp copy, so edits in Obsidian never touch it. When a feature needs example notes, add them to `dev-vault/` (nothing personal: the repo is public).
- `devtools/config.json` sets the build command, vault, Obsidian version and the note opened at start.
- `devtools/Dockerfile` builds the same environment as a container: `docker build -t obsidian-plugin-dev devtools && docker run --rm -it -v "$PWD":/workspace obsidian-plugin-dev`.
- Every push to `main` publishes a `X.Y.Z-dev.N` GitHub release (`.github/workflows/dev-release.yml`) that the BRAT plugin installs on phones.
