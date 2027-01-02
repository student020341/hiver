#!/usr/bin/env bash
set -euo pipefail

# Single no-cache dev server for hiver (game, sandbox, and polyp) with an interactive menu.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-8000}"
BASE="http://127.0.0.1:${PORT}"

# Open URL in the user's default browser (macOS `open`, Linux `xdg-open`, or Chromium fallback).
open_browser() {
  local url="$1"
  if command -v open >/dev/null 2>&1; then
    open "$url" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 || true
  elif command -v brave >/dev/null 2>&1; then
    brave "$url" >/dev/null 2>&1 &
  elif command -v google-chrome-stable >/dev/null 2>&1; then
    google-chrome-stable "$url" >/dev/null 2>&1 &
  fi
}

# Stop the local server cleanly when exiting.
SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# Start the no-cache static server only if PORT is not already active.
if python3 -c "import socket; s = socket.create_connection(('127.0.0.1', ${PORT}), 0.1); s.close()" 2>/dev/null; then
  echo "Reusing existing server at ${BASE}"
else
  python3 - "$PORT" "$ROOT" <<'PY' >/dev/null 2>&1 &
import functools, http.server, sys

port = int(sys.argv[1])
root = sys.argv[2]

class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Pragma", "no-cache")
        super().end_headers()

handler = functools.partial(NoCacheHandler, directory=root)
server = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
server.serve_forever()
PY
  SERVER_PID=$!

  for _ in {1..20}; do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "Failed to start server on port ${PORT}." >&2
      exit 1
    fi
    if python3 -c "import socket; s = socket.create_connection(('127.0.0.1', ${PORT}), 0.1); s.close()" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
  echo "Serving ${ROOT} at ${BASE} (no-cache)"
fi

# Interactive launcher menu; clears neatly on each selection while keeping the server running.
last_msg="Serving ${ROOT} at ${BASE} (no-cache)"
while true; do
  clear 2>/dev/null || true
  echo "${last_msg}"
  echo ""
  echo "  0) index    (${BASE}/)"
  echo "  1) game     (${BASE}/game/)"
  echo "  2) sandbox  (${BASE}/sandbox/)"
  echo "  3) polyp    (${BASE}/tools/polyp/)"
  echo "  4) polyp-v2 (${BASE}/tools/polyp-v2/)"
  echo "  5) hangar   (${BASE}/tools/hangar/)"
  echo "  q) quit"
  read -r -p "Open [0-5, q]: " choice || break

  case "$choice" in
    0) open_browser "${BASE}/"; last_msg="Opened index  (${BASE}/)" ;;
    1) open_browser "${BASE}/game/"; last_msg="Opened game  (${BASE}/game/)" ;;
    2) open_browser "${BASE}/sandbox/"; last_msg="Opened sandbox  (${BASE}/sandbox/)" ;;
    3) open_browser "${BASE}/tools/polyp/"; last_msg="Opened polyp  (${BASE}/tools/polyp/)" ;;
    4) open_browser "${BASE}/tools/polyp-v2/"; last_msg="Opened polyp-v2  (${BASE}/tools/polyp-v2/)" ;;
    5) open_browser "${BASE}/tools/hangar/"; last_msg="Opened hangar  (${BASE}/tools/hangar/)" ;;
    q|Q) break ;;
    *) last_msg="Enter 0-5 or q." ;;
  esac
done
