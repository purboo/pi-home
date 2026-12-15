import { readFileSync } from "node:fs";
import { bin, request } from "./ipc.mjs";

// Optionally compose the installation candidate, preserving the user's picker and key table.
export function withConfig(config) {
  const picker = /^(bind g display-popup [^\n]*?"tmux list-sessions -F '#S' \| )(?=fzf )/m;
  const filter = "grep -Ev '^@(pi-home(-[0-9a-f]+)?|later)$' | ";
  if (!picker.test(config)) throw new Error("Unrecognized prefix+g picker; configuration unchanged");
  return config.replace(picker, (_, prefix) => prefix + filter).trimEnd() + "\n\n" + snippet();
}

export function snippet() {
  const command = `'${bin.replaceAll("'", "'\\''")}'`;
  const toggle = `run-shell -b "${command} toggle '#{client_name}'"`;
  const narrow = "#{e|<:#{client_width},115}";
  const color = "#{?#{==:#{@pi_home_tone},error},#f38ba8,#{?#{==:#{@pi_home_tone},turn},#f9e2af,#{?#{==:#{@pi_home_tone},working},#a6adc8,#6c7086}}}";
  const hooks = ["pane-focus-in", "window-linked", "window-unlinked", "window-renamed", "session-renamed", "pane-exited"];
  return `# Pi Home
set -g mouse on
set -g focus-events on
bind Space ${toggle}
bind -n MouseDown1StatusLeft ${toggle}
bind -n MouseDown1StatusRight ${toggle}
set -g status-left-length 30
set -g status-right-length 24
set -g status-left '#{?${narrow},#[fg=#b4befe#,bold] Home #[bg=#1e1e2e] #[fg=#1e1e2e#,bg=#89b4fa#,bold] #S ,#[fg=#b4befe#,bg=#313244] Home #[bg=#1e1e2e] #[fg=#1e1e2e#,bg=#89b4fa#,bold] #S }#[default] '
set -g status-right '#[fg=#f9e2af] #{@pi_home_ready} #{?${narrow},,#[fg=#6c7086]%H:%M }'
setw -g window-status-format '#[fg=${color}] #I:#W '
setw -g window-status-current-format '#[fg=${color.replace("#6c7086", "#cdd6f4")},bg=#313244,bold] #I:#W#{?window_zoomed_flag, [Z],} '
${hooks.map(event => `set-hook -g ${event}[817] "run-shell -b \\"${command} hook ${event} #{pane_id}\\""`).join("\n")}
# Existing prefix+g picker: filter its list-sessions input, without rebinding g here:
# tmux list-sessions -F '#S' | grep -Ev '^@(pi-home(-[0-9a-f]+)?|later)$' | fzf ... | xargs -r -I{} tmux switch-client -t '={}'`;
}

export async function main([cmd, ...args]) {
  switch (cmd) {
    case "tmux-snippet": return console.log(args[0] === "--with-config" ? withConfig(readFileSync(0, "utf8")) : snippet());
    case "daemon": return (await import("./daemon.mjs")).daemon();
    case "tui": return (await import("./tui.mjs")).tui();
    case "status": return console.log(JSON.stringify(await request({ type: "status" }), null, 2));
    case "hook":
      await request({ type: "hook", event: args[0], pane: args[1] || process.env.TMUX_PANE });
      return;
    case "toggle": case "open":
      await request({ type: cmd, client: args[0], pane: process.env.TMUX_PANE });
      return;
    default:
      if (cmd && !["-h", "--help", "help"].includes(cmd)) throw new Error("Unknown command");
      console.log("pi-home toggle|open [client_name] | tui | daemon | hook <event> [pane] | status | tmux-snippet");
  }
}
