#!/usr/bin/env python3
"""The plain connector for a fresh agent: what it types goes to pawmusic's MCP
server, and what the server says comes back. Nothing else.

    python connect.py start <pawmusic checkout> <python with the engine's packages>   # once, stays running
    python connect.py tools                     # the tools and what they say about themselves
    python connect.py call <tool> '<json args>'
"""

import json
import os
from pathlib import Path
import queue
import socket
import socketserver
import subprocess
import sys
import threading
import time

HERE = Path(__file__).resolve().parent
SOCK = str(HERE / "sock")


def ask(method, params):
    with socket.socket(socket.AF_UNIX) as s:
        s.connect(SOCK)
        s.sendall((json.dumps({"method": method, "params": params}) + "\n").encode())
        return json.loads(s.makefile().readline())


def serve(repo, python):
    data = HERE / "studio"
    data.mkdir(exist_ok=True)
    songs = [{"id": p.name, "dir": str(p)} for p in sorted((HERE / "songs").iterdir())]
    (data / "config.json").write_text(json.dumps({"engine": repo, "python": python, "songs": songs, "plugins": []}), encoding="utf-8")
    server = subprocess.Popen(["node", repo + "/integrations/minimax-code/miniapp/node/pawmusic-mcp.mjs", "--codex"],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(HERE / "server.err", "a", encoding="utf-8"),
                              env=dict(os.environ, PAWMUSIC_STUDIO_DATA=str(data), PYTHONDONTWRITEBYTECODE="1"), text=True, bufsize=1)
    pending, count, lock = {}, [0], threading.Lock()
    log = open(HERE / "calls.jsonl", "a", encoding="utf-8")

    def send(message):
        with lock:
            server.stdin.write(json.dumps(message) + "\n")
            server.stdin.flush()

    def read():
        for line in server.stdout:
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if "method" in message:
                if "id" in message:
                    send({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": "not supported by this client"}})
                continue
            waiting = pending.pop(message.get("id"), None)
            if waiting:
                waiting.put(message)

    threading.Thread(target=read, daemon=True).start()

    def call(method, params):
        with lock:
            count[0] += 1
            number = count[0]
        waiting = pending[number] = queue.Queue()
        started = time.time()
        send({"jsonrpc": "2.0", "id": number, "method": method, "params": params})
        reply = waiting.get(timeout=1800)
        log.write(json.dumps({"t": started, "seconds": round(time.time() - started, 2), "method": method, "params": params, "response": reply}) + "\n")
        log.flush()
        return reply

    call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "fresh-agent", "version": "1"}})
    send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            request = json.loads(self.rfile.readline())
            self.wfile.write((json.dumps(call(request["method"], request.get("params", {}))) + "\n").encode())

    if os.path.exists(SOCK):
        os.unlink(SOCK)
    print("connected", flush=True)
    socketserver.ThreadingUnixStreamServer(SOCK, Handler).serve_forever()


if __name__ == "__main__":
    what = sys.argv[1]
    if what == "start":
        serve(sys.argv[2], sys.argv[3])
    elif what == "tools":
        for tool in ask("tools/list", {})["result"]["tools"]:
            print("##", tool["name"])
            print(tool.get("description", ""))
            print(json.dumps(tool.get("inputSchema", {}).get("properties", {}))[:600])
    else:
        reply = ask("tools/call", {"name": sys.argv[2], "arguments": json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}})
        result = reply.get("result") or reply
        for item in result.get("content", []) if isinstance(result, dict) else []:
            print(item.get("text", f"[{item.get('type')}]"))
        if not isinstance(result, dict) or "content" not in result:
            print(json.dumps(result))
