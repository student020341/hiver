#!/usr/bin/env bash
set -euo pipefail

# Serve the repo root over localhost with no-store headers and open polyp in a browser tab.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${1:-${PORT:-8000}}"
URL="http://127.0.0.1:${PORT}/tools/polyp/"

# Stop the local server when the user exits with Ctrl+C or closes the shell.
SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# Tiny inline HTTP server subclass so edits to HTML/CSS/ES modules never serve stale cache.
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

# Wait briefly until the HTTP server responds (or fails fast on a busy port).
for _ in {1..20}; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Failed to start server on port ${PORT} (already in use?)." >&2
    exit 1
  fi
  if python3 -c "import socket; s = socket.create_connection(('127.0.0.1', ${PORT}), 0.1); s.close()" 2>/dev/null; then
    break
  fi
  sleep 0.1
done

echo "Serving ${ROOT} (no-cache)"
echo "Opening ${URL} (Ctrl+C to stop)"

if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL" >/dev/null 2>&1 || true
elif command -v brave >/dev/null 2>&1; then
  brave "$URL" >/dev/null 2>&1 &
elif command -v google-chrome-stable >/dev/null 2>&1; then
  google-chrome-stable "$URL" >/dev/null 2>&1 &
fi

wait "$SERVER_PID"
