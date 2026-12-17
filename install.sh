#!/bin/bash
# Installs videomaster for Claude Code, and the tools it needs when they are missing.
# curl -fsSL https://raw.githubusercontent.com/CBC-Tola/videomaster/main/install.sh | bash
set -euo pipefail

say() { printf '\033[1m%s\033[0m\n' "$*"; }
stop() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

find_brew() {
  local brew
  for brew in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if ! has brew && [ -x "$brew" ]; then eval "$("$brew" shellenv)"; fi
  done
  has brew
}

get_brew() {
  find_brew && return
  say "Installing Homebrew. It asks for the password of this Mac."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" </dev/tty
  find_brew || stop "Homebrew could not be installed. See https://brew.sh, then run this line again."
  # A new terminal finds the tools only when this line is there.
  if ! grep -qs "brew shellenv" "$HOME/.zprofile"; then echo "eval \"\$($(command -v brew) shellenv)\"" >>"$HOME/.zprofile"; fi
}

get() {
  get_brew
  say "Installing $1"
  brew install "${@:2}" </dev/null
}

node_ok() { has node && has npm && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]; }
chrome_ok() { [ -d "/Applications/Google Chrome.app" ] || [ -d "$HOME/Applications/Google Chrome.app" ]; }

main() {
  [ "$(uname -s)" = Darwin ] || stop "videomaster works only on a Mac for now."
  find_brew || true

  node_ok || get "Node" node
  hash -r
  node_ok || stop "Node $(node -v) is used first, and videomaster needs 22 or newer. Update it (with nvm: nvm install 22 && nvm alias default 22), then run this line again."
  { has ffmpeg && has ffprobe; } || get "ffmpeg" ffmpeg
  chrome_ok || get "Google Chrome" --cask google-chrome
  has claude || get "Claude Code" --cask claude-code
  hash -r

  say "Installing videomaster"
  claude plugin marketplace add CBC-Tola/videomaster </dev/null >/dev/null 2>&1 || true
  claude plugin marketplace update videomaster </dev/null >/dev/null
  claude plugin install videomaster@videomaster </dev/null >/dev/null
  claude plugin update videomaster@videomaster </dev/null >/dev/null

  local folder
  folder=$(claude plugin list --json </dev/null | node -e '
    const found = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const all = Array.isArray(found) ? found : found.installed || [];
    console.log(all.find((p) => p.id === "videomaster@videomaster")?.installPath || "");')
  [ -f "$folder/scripts/vm.mjs" ] || stop "The plugin was not installed. Try these two lines in Claude Code: /plugin marketplace add CBC-Tola/videomaster  and  /plugin install videomaster@videomaster"
  (cd "$folder" && node scripts/vm.mjs setup)

  say "Done. Now open your project in a terminal and type: claude"
  echo "Then ask for a video:  /videomaster:make tour"
}

main
