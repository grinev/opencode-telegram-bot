#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077

REPO=https://github.com/Imluckyluke/opencode-telegram-bot.git
base=${OPENCODE_INSTALL_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/opencode-telegram-installer}
app_home=${OPENCODE_TELEGRAM_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode-telegram-bot}
export OPENCODE_TELEGRAM_HOME="$app_home"
export PATH="$base/node/bin:$base/opencode/bin:$PATH"

usage() {
  cat <<'EOF'
OpenCode Telegram Bot installer (Linux, run as the bot's OS user)
  no options                   Open interactive menu
  --install                    Install dependencies, build, and configure the bot
  --configure                  Configure required and optional variables
  --ai-env                     Edit OpenCode URL/auth, models and Git/deployment variables
  --build                      Build without changing settings or starting the bot
  --install-opencode [v1|v2]  Install OpenCode locally for this OS user (default v2)
  --install-media             Install optional FFmpeg/ffprobe (Debian/Ubuntu)
  --login [provider]           Open official OpenCode login; omit for provider picker
  --accounts                   List OpenCode credentials without exporting secrets
  --switch-account             Choose an active OpenCode V2 account
  --compat                     Toggle Rich text or Live updates for older Telegram clients
  --legacy                     Turn both off for older Telegram clients (e.g. 12.2.10)
  --start | --stop | --restart | --status | --logs
  --help
EOF
}

die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "Install $1 with your OS package manager and retry."; }

ensure_source() {
  if [[ -n $source_dir && -f $source_dir/scripts/install-config.mjs ]]; then return; fi
  source_dir="$base/source"
  if [[ ! -f $source_dir/scripts/install-config.mjs ]]; then
    [[ ! -e $source_dir ]] || die 'Installer source already exists but is incomplete.'
    need git
    mkdir -p -- "$base"
    git clone --depth 1 -- "$REPO" "$source_dir"
  fi
  [[ -f $source_dir/scripts/install-config.mjs ]] || die 'This installer release is not published to the source branch yet.'
}

node_ok() {
  command -v node >/dev/null && node -e '
    const [major,minor]=process.versions.node.split(".").map(Number);
    process.exit((major===22 && minor>=14) || (major===23 && minor>=6) || major>=24 ? 0 : 1);'
}

ensure_node() {
  if node_ok && { [[ ${1:-} != npm ]] || command -v npm >/dev/null; }; then return; fi
  need curl; need tar; need xz; need sha256sum
  local arch tmp name origin
  case $(uname -m) in
    x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) die 'Install a supported Node.js and npm manually on this architecture.';;
  esac
  name="node-v22.22.1-linux-$arch.tar.xz"
  origin=https://nodejs.org/dist/v22.22.1
  mkdir -p -- "$base"
  tmp=$(mktemp -d "$base/.node.XXXXXXXX")
  (
    trap 'rm -f -- "$tmp/$name" "$tmp/SHASUMS256.txt"; rmdir -- "$tmp" 2>/dev/null || true' EXIT
    cd -- "$tmp"
    curl -fsSLO "$origin/$name"
    curl -fsSLO "$origin/SHASUMS256.txt"
    grep -F "  $name" SHASUMS256.txt | sha256sum --check -
    mkdir -p -- "$base/node"
    tar -xJf "$name" --strip-components=1 --touch --no-same-owner --no-same-permissions -C "$base/node"
  )
  node_ok && command -v npm >/dev/null || die 'Node.js/npm could not start.'
}

build() {
  ensure_source
  ensure_node npm
  (cd -- "$source_dir" && npm ci --include=dev && npm run build)
}

interactive() {
  if [[ ! -t 0 ]]; then
    [[ -r /dev/tty ]] || die 'Run this action in an interactive terminal.'
    exec </dev/tty || die 'Run this action in an interactive terminal.'
  fi
}

run_config() {
  ensure_source
  ensure_node
  node "$source_dir/scripts/install-config.mjs" "$@"
}

configure() { interactive; run_config configure; }

install_opencode() {
  ensure_node npm
  local package
  case ${1:-v2} in
    v1) package=opencode-ai;; v2) package=@opencode/cli;; *) die 'Choose v1 or v2.';;
  esac
  npm install --global --prefix "$base/opencode" "$package"
  "$base/opencode/bin/opencode" --version
}

install_media() {
  if command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then
    printf 'FFmpeg and ffprobe are already available.\n'
    return
  fi
  command -v apt-get >/dev/null || die 'Install ffmpeg with your OS package manager.'
  if [[ $EUID = 0 ]]; then
    apt-get update && apt-get install -y ffmpeg
  else
    need sudo
    sudo apt-get update && sudo apt-get install -y ffmpeg
  fi
}

bot() {
  ensure_source
  ensure_node
  [[ -f $source_dir/dist/cli.js ]] || die 'Build first with --build or --install.'
  (cd -- "$source_dir" && node dist/cli.js "$@")
}

logs() {
  [[ -d $app_home/logs ]] || die 'No bot logs yet.'
  local file latest=''
  for file in "$app_home"/logs/*.log; do
    [[ -f $file ]] || continue
    if [[ -z $latest || $file -nt $latest ]]; then latest=$file; fi
  done
  [[ -n $latest ]] || die 'No bot logs yet.'
  tail -n 80 -- "$latest"
}

install_bot() {
  interactive
  build
  if ! command -v opencode >/dev/null; then
    local choice
    read -rp 'Install OpenCode locally? [2=v2 / 1=v1 / Enter=use an external server] ' choice
    case $choice in 2) install_opencode v2;; 1) install_opencode v1;; '') :;; *) die 'Invalid OpenCode selection.';; esac
  fi
  configure
  local start_now
  read -rp 'Start the bot now? [y/N] ' start_now
  if [[ $start_now == [yY] ]]; then bot start --daemon --mode installed; fi
}

menu() {
  interactive
  # A failed action goes back to the menu; each action still fails fast.
  set +e
  while true; do
    printf '\n1) Install + configure   2) Configure only   3) Install OpenCode CLI\n4) Provider login       5) List accounts     6) Switch active V2 account\n7) Start   8) Stop   9) Restart   10) Status   11) Logs\n12) Install optional FFmpeg/ffprobe\n13) Telegram compatibility (for older clients, turn off Rich text and Live updates)\n14) AI / OpenCode environment (server URL/password, models, GitHub, Vercel)\n0) Exit\n'
    local choice version provider
    read -rp '> ' choice || break
    case $choice in
      1) (set -e; install_bot);; 2) (set -e; configure);;
      3) if read -rp 'Version [v2]: ' version; then (set -e; install_opencode "${version:-v2}"); fi;;
      4) if read -rp 'Provider ID [Enter: show all]: ' provider; then (set -e; run_config login "$provider"); fi;;
      5) (set -e; run_config accounts);; 6) (set -e; run_config switch);;
      7) (set -e; bot start --daemon --mode installed);; 8) (set -e; bot stop);;
      9) (set -e; bot stop; bot start --daemon --mode installed);; 10) (set -e; bot status);; 11) (set -e; logs);;
      12) (set -e; install_media);;
      13) (set -e; run_config compat);;
      14) (set -e; run_config ai-env);;
      0) break;; *) printf 'Unknown option.\n';;
    esac
  done
}

source_dir=''
if [[ -n ${BASH_SOURCE[0]:-} && -f ${BASH_SOURCE[0]} ]]; then
  source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
fi

case ${1:---menu} in
  --help|-h) usage;;
  --menu) menu;;
  --install) install_bot;;
  --configure) configure;;
  --ai-env) interactive; run_config ai-env;;
  --build) build;;
  --install-opencode) install_opencode "${2:-v2}";;
  --install-media) install_media;;
  --login) interactive; run_config login "${2:-}";;
  --accounts) run_config accounts;;
  --switch-account) interactive; run_config switch;;
  --compat) interactive; run_config compat;;
  --legacy) run_config legacy;;
  --start) bot start --daemon --mode installed;;
  --stop) bot stop;;
  --restart) bot stop && bot start --daemon --mode installed;;
  --status) bot status;;
  --logs) logs;;
  *) usage >&2; exit 2;;
esac
