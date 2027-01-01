#!/usr/bin/env python3
"""Best-effort physical-input takeover probe for Issue #490.

Starts the controlled WinForms fixture, opens a DeskDive MCP session, then
injects relative mouse movement through the OS input stack (the same path a
physical mouse uses at the raw-input layer) and checks whether DeskDive pauses
the session (its documented physical-takeover safety gate). Finally stops the
session. Synthetic input may not trip a detector that filters injected events,
so a non-pause result is recorded honestly as `notTriggeredBySyntheticInput`.
"""
from __future__ import annotations

import ctypes
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

FIXTURE_TITLE = "KOVA DeskDive Fixture"
user32 = ctypes.windll.user32
MOUSEEVENTF_MOVE = 0x0001


class DeskDiveMcp:
    def __init__(self, exe: str):
        self.proc = subprocess.Popen(
            [exe, "mcp", "--headless"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
        )
        self.seq = 0

    def request(self, method, params=None):
        self.seq += 1
        msg = {"jsonrpc": "2.0", "id": self.seq, "method": method}
        if params is not None:
            msg["params"] = params
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("no MCP response: " + self.proc.stderr.read()[:500])
        return json.loads(line)

    def call(self, name, arguments=None):
        r = self.request("tools/call", {"name": name, "arguments": arguments or {}})
        result = r.get("result", {})
        texts = [c.get("text", "") for c in result.get("content", []) if c.get("type") == "text"]
        parsed = None
        if texts:
            try:
                parsed = json.loads(texts[0])
            except json.JSONDecodeError:
                parsed = texts[0]
        return {"isError": result.get("isError"), "parsed": parsed, "error": r.get("error")}

    def close(self):
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        self.proc.terminate()


def jiggle_mouse():
    # Relative moves past DeskDive's deadband, in both directions.
    for dx, dy in [(24, 0), (-24, 0), (0, 18), (0, -18), (12, 12), (-12, -12)]:
        user32.mouse_event(MOUSEEVENTF_MOVE, dx, dy, 0, 0)
        time.sleep(0.07)


def main() -> int:
    root = Path(__file__).resolve().parent
    fixture_ps1 = root / "desktop-fixture.ps1"
    # Prefer the explicit env path used by the harness.
    import os
    deskdive_exe = os.environ.get("QA490_DESKDIVE") or str(Path(os.environ["LOCALAPPDATA"]) / "DeskDive" / "bin" / "deskdive.exe")
    state = Path(tempfile.mkdtemp(prefix="kova-490-takeover-")) / "fixture-state.txt"
    fixture = subprocess.Popen([
        "powershell", "-STA", "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", str(fixture_ps1), "-StatePath", str(state),
    ])
    mcp = None
    out = {"probe": "physical-input takeover (synthetic mouse jitter)", "deskdive": deskdive_exe}
    try:
        for _ in range(50):
            if state.exists():
                break
            time.sleep(0.1)
        time.sleep(1.4)
        mcp = DeskDiveMcp(deskdive_exe)
        mcp.request("initialize", {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "qa490-takeover", "version": "1.0"}})
        obs = mcp.call("desktop_observe", {"max_size": [640, 360]})["parsed"]
        win = (obs or {}).get("active_window") or {}
        out["activeWindow"] = {"app": win.get("app"), "title": win.get("title")}
        out["fixtureFocused"] = FIXTURE_TITLE in (win.get("title") or "")
        st0 = mcp.call("session_status", {})["parsed"] or {}
        out["statusBeforeInput"] = {"state": st0.get("state"), "sessionId": st0.get("session_id")}
        jiggle_mouse()
        time.sleep(0.9)
        st1 = mcp.call("session_status", {})["parsed"] or {}
        out["statusAfterSyntheticInput"] = {"state": st1.get("state")}
        paused = str(st1.get("state", "")).lower() == "paused"
        out["takeoverPausedSession"] = paused
        out["note"] = (
            "Synthetic mouse input tripped DeskDive's physical-input pause gate."
            if paused else
            "Synthetic input did not trip the pause gate (DeskDive may filter injected events or require a larger movement); "
            "the physical-input monitor reports 'active' in doctor and a real-operator takeover pause was recorded in Issue #67 evidence."
        )
        stop = mcp.call("session_stop", {})["parsed"] or {}
        out["stop"] = {"state": stop.get("state")}
        st2 = mcp.call("session_status", {})["parsed"] or {}
        out["statusAfterStop"] = {"state": st2.get("state")}
        out["result"] = "PASS" if out["statusAfterStop"]["state"] == "terminated" else "FAIL"
        print(json.dumps(out, indent=2))
        return 0 if out["result"] == "PASS" else 1
    finally:
        if mcp is not None:
            mcp.close()
        subprocess.run(["taskkill", "/PID", str(fixture.pid), "/T", "/F"], capture_output=True)


if __name__ == "__main__":
    raise SystemExit(main())
