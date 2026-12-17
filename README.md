# pi-home

A quiet, live, keyboard- and touch-friendly **Home** for interactive [Pi](https://github.com/earendil-works/pi-coding-agent) sessions across a tmux server.

- **Zero runtime npm dependencies.** CLI and daemon run on Node 22.19+ on Linux; Pi loads `src/extension.ts` under Node or Bun. Tested with `tmux 3.8`.
- **Sub-2ms window switching:** A persistent `tmux -C` control channel (`ignore-size,no-output`) with automatic reconnection keeps desktop `↑`/`↓` session switching around ~1.5ms even when `tmux` is installed via Snap.
- **Desktop (`>= 115` cols) — Arc-style persistent left sidebar:** Docks cleanly on the left (and follows you across manual tmux tab/session switches while open) while the real, live Pi pane stays interactive on the right. Press `i` for **one-shot quick reply** directly in Pi's real input box (keeps split open with a warm amber divider, warm sidebar badge, and `↵ back to Home · Esc cancel` in Pi's footer; hitting `Enter` sends and snaps focus back to Home, empty-editor `Esc` cancels without aborting Pi). Press `Enter` to **fully enter** the session (tucks Home away so Pi expands to 100% width). Press `→` / `Tab` (or click the right pane) to keep the split open without auto-return; press `prefix Space` / `M-0` / click `Home` to return or toggle; press `Esc` / `q` to hide.
- **Mobile (`< 115` cols, e.g. iPhone Termius 53 cols) — Isolated fullscreen Home + truecolor Live Peek:** Runs in its own `@pi-home-<hash>` session without disturbing desktop windows. Compact 1-line rows sit above a ~65%-height rounded-box Live Peek window (`capture-pane -e`, 350ms streaming updates). Tap any row to preview, tap anywhere inside the Live Peek box to open full-screen Pi and type, or tap `[ Later ]` / `[ Restore ]` directly on the bottom border.

## Status Model

Window titles take precedence over probe names (generic shell/process titles fall back to probe name or working directory). Existing Pi sessions automatically reconnect to a restarted daemon with zero `/reload`.

- **YOUR TURN**: blocking prompts, errors, questions, and ordinary stops (settled after 1.5s to avoid flicker). Subagent `asking`, `paused`, and aggregate `busy` flags are never surfaced as user prompts.
- **WORKING**: live main tool/action and age, or active/queued durable subagents while the main agent is idle, plus Pi's reported context usage `%`.
- **Later**: press `l` (or tap `[ Later ]`) on any `YOUR TURN` or `WORKING` window to park it in `@later` while keeping Pi running and recording its original session in `@pi_home_origin`. Expanding `Later` lets you live-peek parked windows without restoring them; `l` or `[ Restore ]` moves the whole window back to its origin session (recreating it if gone).

## Search

Press `/` in Home, `Ctrl+b P` (tmux prefix + `P`) anywhere, or `/recall [query]` in Pi. Live windows come first, followed by up to eight recently closed conversations. Type to search history in English or CJK. Live sessions reported by Pi are excluded from history.

Use `↑`/`↓` to select. History previews stay in the sidebar or the mobile preview box; `Ctrl-U`/`Ctrl-D` scroll. `Enter` revives the session in a new full-width window, `Ctrl-F` forks it, and `Esc` returns to Home. On mobile, tap the selected row or preview to revive.

The daemon incrementally indexes session files in the background using Node's built-in SQLite. The local index contains conversation excerpts. Defaults: `~/.pi/agent/sessions` and `~/.pi/agent/recall/index.sqlite`. Override with `PI_CODING_AGENT_DIR`, or individually with `PI_RECALL_SESSIONS_DIR` and `PI_RECALL_DB`.

## Integration

The package exposes `./src/extension.ts` for Pi and `bin/pi-home` for tmux. Generate a tmux config snippet without mutating your config automatically:

```sh
pi-home tmux-snippet
pi-home tmux-snippet --with-config < ~/.tmux.conf
```

- `tmux-snippet` binds `prefix Space` and both sides of the status bar (`MouseDown1StatusLeft` / `MouseDown1StatusRight`) and installs lightweight hooks.
- `--with-config` also filters internal `@pi-home*` and `@later` sessions out of an existing `prefix g` fzf session picker.
- Optional zero-prefix toggle in `~/.tmux.conf`:
  ```tmux
  bind -n M-0 run-shell -b "'/path/to/pi-home' toggle '#{client_name}'"
  ```

### CLI

- `pi-home toggle [client_name]` — open sidebar / return focus to sidebar / hide sidebar
- `pi-home open [client_name]` — open Home
- `pi-home search [client_name] [--query <q>]` — open Home in search mode
- `pi-home recall sync [--force]`, `pi-home recall search <query...>`, `pi-home recall stats` — index, search or inspect the local archive as JSON without tmux
- `pi-home status` — print current JSON snapshot
- `pi-home tmux-snippet [--with-config]` — print tmux integration snippet

Reserved internal session names: `@pi-home`, `@pi-home-<16hex>`, `@later`. Only the desktop pane marked with pane-local `@pi_home_sidebar=1` is ever moved between windows. State flows over an NDJSON Unix socket in `~/.pi/agent/home` (`0700`).

## Verify

```sh
npm test
npm run smoke
```

The smoke test requires `script` from `util-linux`. It spins up an isolated `tmux -L pi-home-test-<pid>` server with dual 174-col desktop and 53-col mobile pseudo-terminals, exercises docking, focus, Live Peek, `Later`/`Restore`, and clean daemon shutdown.
