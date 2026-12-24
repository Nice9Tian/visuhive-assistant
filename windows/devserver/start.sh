#!/usr/bin/env bash
# WinAuto 界面开发：起后台（只听 127.0.0.1）和 Vite（代理到后台），见 devserver/README.md。
#
#   devserver/start.sh           后台 + Vite 一起在前台跑，Ctrl+C 一起停；就绪后打印一次带 ?token= 的浏览地址
#   devserver/start.sh backend   只跑后台（systemd 的 winauto-backend.service 用）
#   devserver/start.sh vite      只跑 Vite（systemd 的 winauto-vite.service 用）
#   devserver/start.sh url       打印浏览地址（从 token 文件读 token）
#
# 选项（可出现在任意位置）：
#   --ext-dir <dir>             额外加载的外部扩展目录（可重复；支持单扩展目录或含 */extension.ini 的根目录，
#                               也支持 --ext-dir=<dir> 写法，会规范化为绝对路径并合并进 WINAUTO_EXTRA_EXT_DIRS）
#
# 环境变量（都可不设）：
#   WINAUTO_PYTHON              后台用的 python，缺省 <仓库>/.venv/bin/python
#   WINAUTO_PORT                后台端口；WINAUTO_VITE_PORT  Vite 端口。
#                               不设时前台模式用 `port-gate alloc -n 2` 分；backend / vite 子命令必须设（两个服务要对上）
#   WINAUTO_DATA_DIR            用户数据目录，缺省 ${XDG_DATA_HOME:-~/.local/share}/WinAuto；后台的工作目录也切到这里
#   WINAUTO_DEV_TOKEN_FILE      开发用固定 token 的文件，缺省 $WINAUTO_DATA_DIR/dev-token（后台没有就建，权限 0600）
#   WINAUTO_EXTRA_EXT_DIRS      额外外部扩展目录列表（: 分隔，可与 --ext-dir 叠加，切工作目录前规范化为绝对路径）
#   WINAUTO_VITE_HOST           Vite 监听地址，缺省 127.0.0.1；写 tailscale 表示用 `tailscale ip -4`（没起来就等）
#   WINAUTO_VITE_ALLOWED_HOSTS  浏览器地址栏里用的 Tailscale MagicDNS 名，逗号分隔；打印地址时用第一个
#   WINAUTO_TAILSCALE_WAIT      等 Tailscale 的秒数，缺省 120
#   WINAUTO_NO_STARTUP=1        不跑扩展的启动钩子（原样传给后台）
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"

die() { echo "start.sh: $*" >&2; exit 1; }

MODE=""
CLI_EXT_DIRS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ext-dir)
      [[ $# -ge 2 && -n "$2" ]] || die "--ext-dir 需要指定目录参数"
      CLI_EXT_DIRS+=("$2")
      shift 2
      ;;
    --ext-dir=*)
      ext_val="${1#--ext-dir=}"
      [[ -n "$ext_val" ]] || die "--ext-dir 需要指定目录参数"
      CLI_EXT_DIRS+=("$ext_val")
      shift
      ;;
    -*)
      die "不认识的选项：$1"
      ;;
    *)
      [[ -z "$MODE" ]] || die "多余的参数：$1"
      MODE="$1"
      shift
      ;;
  esac
done
MODE="${MODE:-all}"

normalize_extra_ext_dirs() {
  local raw_entries=()
  if [[ -n "${WINAUTO_EXTRA_EXT_DIRS:-}" ]]; then
    local IFS=':'
    read -r -a env_parts <<< "$WINAUTO_EXTRA_EXT_DIRS"
    raw_entries+=("${env_parts[@]}")
  fi
  if [[ ${#CLI_EXT_DIRS[@]} -gt 0 ]]; then
    raw_entries+=("${CLI_EXT_DIRS[@]}")
  fi

  local out=()
  local item norm existing dup
  for item in "${raw_entries[@]}"; do
    # 去掉首尾空白
    item="${item#"${item%%[![:space:]]*}"}"
    item="${item%"${item##*[![:space:]]}"}"
    [[ -n "$item" ]] || continue
    if [[ "$item" == "~" ]]; then
      item="$HOME"
    elif [[ "$item" == "~/"* ]]; then
      item="$HOME/${item#~/}"
    fi
    norm="$(realpath -m -- "$item")"
    dup=0
    for existing in "${out[@]}"; do
      if [[ "$existing" == "$norm" ]]; then
        dup=1
        break
      fi
    done
    (( dup == 0 )) && out+=("$norm")
  done

  if [[ ${#out[@]} -gt 0 ]]; then
    local IFS=':'
    WINAUTO_EXTRA_EXT_DIRS="${out[*]}"
    export WINAUTO_EXTRA_EXT_DIRS
  fi
}

normalize_extra_ext_dirs

# 两个路径都转成绝对路径：后台的工作目录会切到数据目录，相对路径在那里会被再解析一次（变成 data/data/…）
WINAUTO_DATA_DIR="${WINAUTO_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/WinAuto}"
WINAUTO_DATA_DIR="$(realpath -m -- "$WINAUTO_DATA_DIR")"
export WINAUTO_DATA_DIR
WINAUTO_DEV_TOKEN_FILE="${WINAUTO_DEV_TOKEN_FILE:-$WINAUTO_DATA_DIR/dev-token}"
WINAUTO_DEV_TOKEN_FILE="$(realpath -m -- "$WINAUTO_DEV_TOKEN_FILE")"
export WINAUTO_DEV_TOKEN_FILE
PYTHON="${WINAUTO_PYTHON:-$REPO/.venv/bin/python}"
VITE_BIN="$HERE/node_modules/.bin/vite"

need_ports() {
  [[ -n "${WINAUTO_PORT:-}" && -n "${WINAUTO_VITE_PORT:-}" ]] \
    || die "要设 WINAUTO_PORT 和 WINAUTO_VITE_PORT（systemd 下写在 ~/.config/winauto/dev.env）"
  [[ "$WINAUTO_PORT" =~ ^[0-9]+$ && "$WINAUTO_VITE_PORT" =~ ^[0-9]+$ ]] \
    || die "WINAUTO_PORT、WINAUTO_VITE_PORT 要写成端口号（从 port-gate range 的段里挑），现在是 $WINAUTO_PORT、$WINAUTO_VITE_PORT"
}

alloc_ports() {
  [[ -n "${WINAUTO_PORT:-}" && -n "${WINAUTO_VITE_PORT:-}" ]] && return
  command -v port-gate >/dev/null || die "没有 port-gate，请设 WINAUTO_PORT 和 WINAUTO_VITE_PORT"
  local ports
  mapfile -t ports < <(port-gate alloc -n 2)
  [[ ${#ports[@]} -eq 2 ]] || die "port-gate alloc -n 2 没给出两个端口"
  export WINAUTO_PORT="${WINAUTO_PORT:-${ports[0]}}"
  export WINAUTO_VITE_PORT="${WINAUTO_VITE_PORT:-${ports[1]}}"
}

resolve_vite_host() {
  local host="${WINAUTO_VITE_HOST:-127.0.0.1}"
  if [[ "$host" == "tailscale" ]]; then
    local waited=0 limit="${WINAUTO_TAILSCALE_WAIT:-120}"
    host=""
    while :; do
      host="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
      [[ -n "$host" ]] && break
      (( waited >= limit )) && die "等了 ${limit} 秒 Tailscale 还没有 IPv4 地址"
      echo "start.sh: Tailscale 还没起来，5 秒后再试" >&2
      sleep 5; waited=$((waited + 5))
    done
  fi
  case "$host" in
    0.0.0.0|::|"[::]"|"*"|"") die "WINAUTO_VITE_HOST=$host 会监听所有网卡，不允许" ;;
  esac
  export WINAUTO_VITE_HOST="$host"
}

port_open() { (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null; }

wait_port() {  # wait_port <host> <port> <pid> <说明>
  local i
  for ((i = 0; i < 600; i++)); do
    port_open "$1" "$2" && return 0
    kill -0 "$3" 2>/dev/null || die "$4 没起来就退出了"
    sleep 0.1
  done
  die "$4 60 秒内没在 $1:$2 上监听"
}

browse_url() {
  [[ -s "$WINAUTO_DEV_TOKEN_FILE" ]] || die "没有 token 文件 $WINAUTO_DEV_TOKEN_FILE（后台起过一次就会有）"
  local token host
  token="$(tr -d '[:space:]' < "$WINAUTO_DEV_TOKEN_FILE")"
  host="${WINAUTO_VITE_ALLOWED_HOSTS:-}"
  host="${host%%,*}"
  host="${host:-${WINAUTO_VITE_HOST:-127.0.0.1}}"
  echo "http://${host}:${WINAUTO_VITE_PORT}/?token=${token}"
}

# 后台：工作目录切到用户数据目录（和壳一样），stdout 里带 token 的 WINAUTO_READY 行不往外打（日志、journal 里都不留）。
run_backend() {
  [[ -x "$PYTHON" ]] || die "找不到 python：$PYTHON（设 WINAUTO_PYTHON，或在仓库根建 .venv）"
  (umask 077; mkdir -p "$WINAUTO_DATA_DIR" "$(dirname "$WINAUTO_DEV_TOKEN_FILE")")
  cd "$WINAUTO_DATA_DIR"
  export PYTHONUNBUFFERED=1
  exec "$PYTHON" "$REPO/backend/server.py" < /dev/null > >(sed -u '/^WINAUTO_READY /d')
}

run_vite() {
  [[ -x "$VITE_BIN" ]] || die "没装 Vite：cd devserver && npm ci"
  cd "$HERE"
  exec "$VITE_BIN" --config "$HERE/vite.config.js"
}

case "$MODE" in
  backend)
    need_ports
    run_backend
    ;;
  vite)
    need_ports
    resolve_vite_host
    run_vite
    ;;
  url)
    need_ports
    resolve_vite_host
    browse_url
    ;;
  all)
    # 先等 Tailscale 再要端口：port-gate 分的端口只保留 120 秒，等 Tailscale 最多也要 120 秒
    resolve_vite_host
    alloc_ports
    backend_pid="" vite_pid=""
    cleanup() {
      trap - EXIT INT TERM
      [[ -n "$vite_pid" ]] && kill "$vite_pid" 2>/dev/null || true
      [[ -n "$backend_pid" ]] && kill "$backend_pid" 2>/dev/null || true
      wait 2>/dev/null || true
    }
    trap cleanup EXIT
    trap 'exit 130' INT TERM
    echo "后台 127.0.0.1:$WINAUTO_PORT，Vite $WINAUTO_VITE_HOST:$WINAUTO_VITE_PORT，数据目录 $WINAUTO_DATA_DIR"
    (run_backend) &
    backend_pid=$!
    wait_port 127.0.0.1 "$WINAUTO_PORT" "$backend_pid" "后台"
    (run_vite) &
    vite_pid=$!
    wait_port "$WINAUTO_VITE_HOST" "$WINAUTO_VITE_PORT" "$vite_pid" "Vite"
    echo
    url="$(browse_url)" || exit 1   # 在 $(…) 里 die 不会让脚本退出，这里接住
    echo "浏览地址（只打印这一次，含登录 token，别外传）："
    echo "  $url"
    echo
    wait -n "$backend_pid" "$vite_pid" || true
    echo "start.sh: 有一个服务退出了，停掉另一个" >&2
    exit 1
    ;;
  *)
    die "不认识的子命令：$MODE（可用：backend、vite、url，或不带参数）"
    ;;
esac
