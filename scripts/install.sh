#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/zhangshihai1232/openclaw-feishu.git"
BRANCH="main"
INSTALL_DIR="${HOME}/.openclaw/extensions/feishu"
CONFIG_FILE="${HOME}/.openclaw/openclaw.json"
BACKUP_DIR="${HOME}/.openclaw/backups"
SKIP_DEPS="0"

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --repo-url URL        Git repository URL to install from
  --branch NAME         Git branch to install
  --install-dir PATH    Plugin install directory
  --config-file PATH    OpenClaw config file path
  --backup-dir PATH     Backup directory
  --skip-deps           Skip npm install --omit=dev
  --help                Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo-url)
      REPO_URL="$2"
      shift 2
      ;;
    --branch)
      BRANCH="$2"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --config-file)
      CONFIG_FILE="$2"
      shift 2
      ;;
    --backup-dir)
      BACKUP_DIR="$2"
      shift 2
      ;;
    --skip-deps)
      SKIP_DEPS="1"
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

require_cmd git
require_cmd python3
require_cmd openclaw

if [[ "$SKIP_DEPS" != "1" ]]; then
  require_cmd npm
fi

mkdir -p "$(dirname "$INSTALL_DIR")" "$BACKUP_DIR"

timestamp="$(date +%Y%m%d-%H%M%S)"

if [[ -e "$INSTALL_DIR" ]]; then
  backup_path="${BACKUP_DIR}/feishu-${timestamp}"
  echo "[openclaw-feishu] Backing up existing plugin dir to: ${backup_path}"
  mv "$INSTALL_DIR" "$backup_path"
fi

echo "[openclaw-feishu] Cloning ${REPO_URL} (${BRANCH}) to ${INSTALL_DIR}"
git clone --depth=1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"

if [[ "$SKIP_DEPS" != "1" ]]; then
  echo "[openclaw-feishu] Installing runtime dependencies"
  (
    cd "$INSTALL_DIR"
    npm install --omit=dev --no-audit --no-fund
  )
else
  echo "[openclaw-feishu] Skipping dependency installation"
fi

mkdir -p "$(dirname "$CONFIG_FILE")"
if [[ -f "$CONFIG_FILE" ]]; then
  config_backup="${CONFIG_FILE}.${timestamp}.bak"
  cp "$CONFIG_FILE" "$config_backup"
  echo "[openclaw-feishu] Backed up config to: ${config_backup}"
fi

python3 - "$CONFIG_FILE" "$INSTALL_DIR" <<'PY'
import json
import os
import sys
from pathlib import Path

config_path = Path(sys.argv[1]).expanduser()
install_dir = str(Path(sys.argv[2]).expanduser())

if config_path.exists():
    raw = config_path.read_text(encoding="utf-8").strip()
    data = json.loads(raw) if raw else {}
else:
    data = {}

if not isinstance(data, dict):
    raise SystemExit("openclaw.json root must be an object")

plugins = data.setdefault("plugins", {})
if not isinstance(plugins, dict):
    raise SystemExit("plugins must be an object")

allow = plugins.setdefault("allow", [])
if not isinstance(allow, list):
    raise SystemExit("plugins.allow must be an array")
if "feishu" not in allow:
    allow.append("feishu")

load = plugins.setdefault("load", {})
if not isinstance(load, dict):
    raise SystemExit("plugins.load must be an object")
paths = load.setdefault("paths", [])
if not isinstance(paths, list):
    raise SystemExit("plugins.load.paths must be an array")
if install_dir not in paths:
    paths.append(install_dir)

entries = plugins.setdefault("entries", {})
if not isinstance(entries, dict):
    raise SystemExit("plugins.entries must be an object")
feishu_entry = entries.setdefault("feishu", {})
if not isinstance(feishu_entry, dict):
    raise SystemExit("plugins.entries.feishu must be an object")
feishu_entry["enabled"] = True

hooks = data.setdefault("hooks", {})
if not isinstance(hooks, dict):
    raise SystemExit("hooks must be an object")
prefixes = hooks.setdefault("allowedSessionKeyPrefixes", [])
if not isinstance(prefixes, list):
    raise SystemExit("hooks.allowedSessionKeyPrefixes must be an array")
if "agent:" not in prefixes:
    prefixes.append("agent:")

config_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY

echo "[openclaw-feishu] Install complete."
echo "[openclaw-feishu] Please review ${CONFIG_FILE}, fill your channels.feishu credentials/botMapping if needed, then restart:"
echo
echo "  openclaw gateway"
