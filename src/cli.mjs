import { readFileSync } from "node:fs";
import { bin, request } from "./ipc.mjs";

// Optionally compose the installation candidate, preserving the user's picker and key table.
export function withConfig(config) {
  const picker = /^(bind g display-popup [^\n]*?"tmux list-sessions -F '#S' \| )(?=fzf )/m;
  const filter = "grep -Ev '^@(pi-home(-[0-9a-f]+)?|later|parked)$' | ";
  if (!picker.test(config)) throw new Error("Unrecognized prefix+g picker; configuration unchanged");
  return config.replace(picker, (_, prefix) => prefix + filter).trimEnd() + "\n\n" + snippet();
}

export function snippet() {
  const command = `'${bin.replaceAll("'", "'\\''")}'`;
  const toggle = `run-shell -b "${command} toggle '#{client_name}'"`;
  const narrow = "#{e|<:#{client_width},115}";
  const color = "#{?#{==:#{@pi_home_tone},error},#cdd6f4,#{?#{==:#{@pi_home_tone},turn},#a6adc8,#{?#{==:#{@pi_home_tone},working},#7f849c,#6c7086}}}";
  const dot = "#{?#{==:#{@pi_home_tone},error},#[fg=#f38ba8]•,#{?#{==:#{@pi_home_tone},turn},#[fg=#f9e2af]•,}}";
  const hooks = ["pane-focus-in", "window-linked", "window-unlinked", "window-renamed", "session-renamed", "pane-exited"];
  return `# Pi Home
set -g mouse on
set -g focus-events on
bind Space ${toggle}
bind-key P run-shell -b "${command} search '#{client_name}'"
bind -n MouseDown1StatusLeft ${toggle}
bind -n MouseDown1StatusRight ${toggle}
set -g status-left-length 30
set -g status-right-length 24
set -g status-left '#[fg=#1e1e2e,bg=#89b4fa,bold] Home #[default] #[fg=#b4befe,bold]#S #[fg=#585b70]› #[default]'
set -g status-right '#[fg=#f9e2af] #{@pi_home_ready} #{?${narrow},,#[fg=#6c7086]%H:%M }'
setw -g window-status-format '#[fg=${color}] #I:#W${dot} '
setw -g window-status-current-format '#[fg=#ffffff,bg=#45475a,bold] #I:#W${dot}#{?window_zoomed_flag,#[fg=#ffffff] [Z],} '
${hooks.map(event => `set-hook -g ${event}[817] "run-shell -b \\"${command} hook ${event} #{pane_id}\\""`).join("\n")}
# Existing prefix+g picker: filter its list-sessions input, without rebinding g here:
# tmux list-sessions -F '#S' | grep -Ev '^@(pi-home(-[0-9a-f]+)?|later|parked)$' | fzf ... | xargs -r -I{} tmux switch-client -t '={}'`;
}

async function recall([action, ...args]) {
  const { openDb } = await import("./recall/db.mjs");
  const db = openDb();
  try {
    if (action === "sync") {
      const { syncAllSessions } = await import("./recall/sync.mjs");
      return syncAllSessions(db, { force: args.includes("--force") });
    }
    if (action === "stats") return db.prepare("SELECT count(*) AS sessions, sum(user_turns) AS turns, max(updated_at) AS latest FROM sessions").get();
    if (action === "search" && args.length) {
      const { querySessions } = await import("./recall/query.mjs");
      return querySessions(db, { query: args.join(" ") });
    }
    throw new Error("Usage: pi-home recall sync [--force] | search <query...> | stats");
  } finally { db.close(); }
}

export async function main([cmd, ...args]) {
  switch (cmd) {
    case "tmux-snippet": return console.log(args[0] === "--with-config" ? withConfig(readFileSync(0, "utf8")) : snippet());
    case "daemon": return (await import("./daemon.mjs")).daemon();
    case "tui": return (await import("./tui.mjs")).tui();
    case "status": return console.log(JSON.stringify(await request({ type: "status" }), null, 2));
    case "recall": return console.log(JSON.stringify(await recall(args), null, 2));
    case "search": {
      const index = args.indexOf("--query");
      const query = index < 0 ? "" : args.splice(index, 2)[1];
      if (query == null || args.length > 1) throw new Error("Usage: pi-home search [client_name] [--query <q>]");
      await request({ type: cmd, client: args[0], pane: process.env.TMUX_PANE, query });
      return;
    }
    case "hook":
      await request({ type: "hook", event: args[0], pane: args[1] || process.env.TMUX_PANE });
      return;
    case "toggle": case "open":
      await request({ type: cmd, client: args[0], pane: process.env.TMUX_PANE });
      return;
    default:
      if (cmd && !["-h", "--help", "help"].includes(cmd)) throw new Error("Unknown command");
      console.log("pi-home toggle|open|search [client_name] [--query <q>] | recall sync [--force] | recall search <query...> | recall stats | tui | daemon | hook <event> [pane] | status | tmux-snippet");
  }
}
