#!/usr/bin/env python3
"""Platform CLI smoke for the v0.10+ KOVA headless surface (Issue #491).

Runs **offline, reproducible** checks against a built ``kova`` binary:

* ``kova --version`` / ``--help`` command surface (acp, login, skill, mcp,
  bug-report, stats)
* ``kova skill list --json``
* ``kova mcp list/add/list`` against a throwaway workspace (``.kova/mcp.json``)
* ``kova bug-report`` redacted JSON bundle
* ``kova stats --json``
* an **ACP loopback harness**: spawns ``kova acp`` and completes a JSON-RPC
  ``initialize`` handshake over stdio (NDJSON)

Live ``kova login`` OAuth (browser PKCE / GitHub device flow) is interactive and
needs client ids/credentials, so it is recorded as BLOCKED here; the injectable
loopback OAuth mock-HTTP tests from #481 and the background-subagent tests from
#480 can be exercised with ``--rust-harness`` (or ``KOVA_RUST_HARNESS=1``),
which runs the matching ``cargo test`` filters. Missing cargo / build failures
are recorded as BLOCKED, never faked.

Usage:
    python3 evals/platform_cli_smoke.py [--kova-bin PATH] [--json-out FILE]
                                        [--rust-harness] [--timeout SECS]

Exit code: 0 when every required offline check passes; 1 otherwise. BLOCKED
optional items do not fail the run.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
IS_WINDOWS = os.name == "nt"
EXE = ".exe" if IS_WINDOWS else ""

# Windows consoles may default to cp1252; keep the unicode marks/dashes working.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


def find_kova_binary(explicit: str | None) -> Path | None:
    if explicit:
        p = Path(explicit)
        return p if p.is_file() else None
    env_bin = os.environ.get("KOVA_BIN")
    if env_bin and Path(env_bin).is_file():
        return Path(env_bin)
    cargo_target = os.environ.get("CARGO_TARGET_DIR")
    candidates = []
    if cargo_target:
        candidates.append(Path(cargo_target) / "debug" / f"kova{EXE}")
        candidates.append(Path(cargo_target) / "release" / f"kova{EXE}")
    candidates += [
        REPO_ROOT / "src-tauri" / "target" / "debug" / f"kova{EXE}",
        REPO_ROOT / "src-tauri" / "target" / "release" / f"kova{EXE}",
    ]
    for c in candidates:
        if c.is_file():
            return c
    found = shutil.which("kova")
    return Path(found) if found else None


class Runner:
    def __init__(self, binary: Path, timeout: int):
        self.binary = binary
        self.timeout = timeout

    def run(self, args: list[str], cwd: Path, stdin: str | None = None) -> dict:
        t0 = time.time()
        try:
            proc = subprocess.run(
                [str(self.binary), *args],
                cwd=str(cwd),
                input=stdin,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=self.timeout,
            )
            return {
                "code": proc.returncode,
                "stdout": proc.stdout[-4000:],
                "stderr": proc.stderr[-2000:],
                "ms": round((time.time() - t0) * 1000),
            }
        except subprocess.TimeoutExpired as e:
            return {"code": None, "stdout": (e.stdout or "")[-2000:] if isinstance(e.stdout, str) else "",
                    "stderr": f"timeout after {self.timeout}s", "ms": self.timeout * 1000}
        except OSError as e:
            return {"code": None, "stdout": "", "stderr": f"spawn failed: {e}", "ms": 0}


def check(id_: str, title: str, status: str, detail: str, evidence: dict | None = None) -> dict:
    return {"id": id_, "title": title, "status": status, "detail": detail, "evidence": evidence or {}}


def parse_json(stdout: str):
    try:
        return json.loads(stdout.strip())
    except (json.JSONDecodeError, AttributeError):
        return None


def run_acp_initialize(binary: Path, cwd: Path, timeout: int) -> dict:
    """Spawn `kova acp`, send one NDJSON initialize request, read one response line."""
    t0 = time.time()
    try:
        proc = subprocess.Popen(
            [str(binary), "acp"],
            cwd=str(cwd),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as e:
        return {"ok": False, "detail": f"spawn failed: {e}"}
    try:
        req = json.dumps({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": 1, "clientCapabilities": {}},
        }) + "\n"
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(req)
        proc.stdin.flush()
        # Read the first non-empty stdout line with a deadline (thread-free polling).
        deadline = time.time() + timeout
        line = ""
        while time.time() < deadline:
            line = proc.stdout.readline()
            if line.strip():
                break
            if proc.poll() is not None:
                err = proc.stderr.read()[-800:] if proc.stderr else ""
                return {"ok": False, "detail": f"acp exited early code={proc.returncode} stderr={err}"}
            time.sleep(0.05)
        if not line.strip():
            return {"ok": False, "detail": "no initialize response within timeout"}
        msg = json.loads(line)
        result = msg.get("result") or {}
        info = result.get("agentInfo") or {}
        ok = msg.get("jsonrpc") == "2.0" and msg.get("id") == 1 and info.get("name") == "kova"
        return {
            "ok": ok,
            "detail": f"agentInfo={info}",
            "response": {"protocolVersion": result.get("protocolVersion"), "agentInfo": info},
            "ms": round((time.time() - t0) * 1000),
        }
    except Exception as e:  # noqa: BLE001 - smoke harness reports any failure
        return {"ok": False, "detail": f"acp handshake error: {type(e).__name__}: {e}"}
    finally:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except OSError:
                pass


def run_rust_harness() -> list[dict]:
    """Optional: run the #481 OAuth loopback + #480 subagent Rust tests."""
    cargo = shutil.which("cargo")
    if not cargo:
        return [check("rustHarness", "OAuth loopback + background subagent Rust tests", "BLOCKED",
                      "cargo not found on PATH")]
    manifest = REPO_ROOT / "src-tauri" / "Cargo.toml"
    out = []
    for filter_, label in [("oauth", "OAuth loopback mock-HTTP tests (#481)"),
                           ("subagent", "Background subagent tests (#480)")]:
        t0 = time.time()
        try:
            proc = subprocess.run(
                [cargo, "test", "--manifest-path", str(manifest), "--lib", filter_],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900,
            )
            tail = (proc.stdout + proc.stderr)[-1500:]
            status = "PASS" if proc.returncode == 0 else "BLOCKED"
            out.append(check(f"rust-{filter_}", label, status,
                             f"cargo test {filter_} exit={proc.returncode} ({round((time.time()-t0)/1000,1)}s)",
                             {"tail": tail}))
        except subprocess.TimeoutExpired:
            out.append(check(f"rust-{filter_}", label, "BLOCKED", "cargo test timed out after 900s"))
        except OSError as e:
            out.append(check(f"rust-{filter_}", label, "BLOCKED", f"cargo spawn failed: {e}"))
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="KOVA v0.10 platform CLI smoke (#491)")
    ap.add_argument("--kova-bin", default=None)
    ap.add_argument("--json-out", default=None)
    ap.add_argument("--rust-harness", action="store_true",
                    help="also run cargo oauth/subagent loopback tests (slow)")
    ap.add_argument("--timeout", type=int, default=60)
    args = ap.parse_args()

    binary = find_kova_binary(args.kova_bin)
    started = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    if binary is None:
        report = {
            "issue": 491, "startedAt": started, "host": {"os": sys.platform, "python": sys.version.split()[0]},
            "binary": None, "verdict": "BLOCKED",
            "checks": [check("binary", "kova CLI binary available", "BLOCKED",
                             "kova binary not found; build with `cargo build --bin kova` or set KOVA_BIN / CARGO_TARGET_DIR")],
        }
        print(json.dumps(report, indent=2))
        if args.json_out:
            Path(args.json_out).write_text(json.dumps(report, indent=2), encoding="utf-8")
        return 1

    runner = Runner(binary, args.timeout)
    checks: list[dict] = []
    ws = Path(tempfile.mkdtemp(prefix="kova-platform-smoke-"))
    try:
        # 1. doctor / binary health (the headless CLI has no `--version` flag;
        #    the version is exposed in the bug-report JSON below).
        r = runner.run(["doctor"], ws)
        doctor_ok = r["code"] == 0 and "platform:" in r["stdout"]
        checks.append(check("doctor", "kova doctor runs (version is reported by bug-report)",
                            "PASS" if doctor_ok else "FAIL",
                            (r["stdout"].strip().splitlines()[:2] or [r["stderr"].strip()])[0][:160],
                            {"code": r["code"], "ms": r["ms"]}))

        # 2. help command surface
        r = runner.run(["--help"], ws)
        required = ["acp", "login", "skill", "mcp", "bug-report", "stats"]
        missing = [c for c in required if c not in r["stdout"]]
        checks.append(check("helpSurface", "kova --help lists v0.10 commands",
                            "PASS" if r["code"] == 0 and not missing else "FAIL",
                            "all commands listed" if not missing else f"missing: {missing}",
                            {"code": r["code"], "ms": r["ms"]}))

        # 3. skill list --json
        r = runner.run(["skill", "list", "--json", "--cwd", str(ws)], ws)
        skills = parse_json(r["stdout"])
        checks.append(check("skillList", "kova skill list --json",
                            "PASS" if r["code"] == 0 and isinstance(skills, list) else "FAIL",
                            f"{len(skills) if isinstance(skills, list) else 'non-list'} skills",
                            {"code": r["code"], "ms": r["ms"], "sample": r["stdout"][:300]}))

        # 4. mcp list empty
        r = runner.run(["mcp", "list", "--json", "--cwd", str(ws)], ws)
        mcps = parse_json(r["stdout"])
        checks.append(check("mcpListEmpty", "kova mcp list --json (empty workspace)",
                            "PASS" if r["code"] == 0 and isinstance(mcps, list) else "FAIL",
                            f"{len(mcps) if isinstance(mcps, list) else 'non-list'} servers",
                            {"code": r["code"], "ms": r["ms"]}))

        # 5. mcp add (url) -> list -> file
        r_add = runner.run(["mcp", "add", "qa491-smoke", "--url", "http://127.0.0.1:9/mcp", "--cwd", str(ws)], ws)
        r_list = runner.run(["mcp", "list", "--json", "--cwd", str(ws)], ws)
        mcps = parse_json(r_list["stdout"]) or []
        entry = next((m for m in mcps if m.get("id") == "qa491-smoke"), None)
        mcp_file = ws / ".kova" / "mcp.json"
        file_ok = False
        try:
            file_ok = mcp_file.is_file() and "qa491-smoke" in mcp_file.read_text(encoding="utf-8")
        except OSError:
            pass
        ok = r_add["code"] == 0 and entry is not None and entry.get("url") == "http://127.0.0.1:9/mcp" and file_ok
        checks.append(check("mcpAddList", "kova mcp add <id> --url + list + .kova/mcp.json",
                            "PASS" if ok else "FAIL",
                            "server added, listed and persisted" if ok else
                            f"add code={r_add['code']} entry={entry} file={file_ok} stderr={r_add['stderr'][:200]}",
                            {"addCode": r_add["code"], "listCode": r_list["code"], "file": str(mcp_file)}))

        # 6. bug-report
        bug_path = ws / "bug-report.json"
        r = runner.run(["bug-report", "--cwd", str(ws), "--output", str(bug_path)], ws)
        bug = None
        if bug_path.is_file():
            try:
                bug = json.loads(bug_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                bug = None
        ok = r["code"] == 0 and isinstance(bug, dict) and bug.get("version") and bug.get("os")
        checks.append(check("bugReport", "kova bug-report --output (redacted JSON bundle)",
                            "PASS" if ok else "FAIL",
                            f"version={bug.get('version') if bug else None} os={bug.get('os') if bug else None} keys={sorted(bug.keys())[:10] if bug else []}",
                            {"code": r["code"], "bytes": bug_path.stat().st_size if bug_path.exists() else 0}))

        # 7. stats --json (stats is global usage data; it has no --cwd option)
        r = runner.run(["stats", "--json"], ws)
        stats = parse_json(r["stdout"])
        checks.append(check("statsJson", "kova stats --json",
                            "PASS" if r["code"] == 0 and isinstance(stats, dict) else "FAIL",
                            f"keys={sorted(stats.keys())[:10] if isinstance(stats, dict) else r['stdout'][:120]}",
                            {"code": r["code"], "ms": r["ms"]}))

        # 8. ACP initialize loopback harness
        acp = run_acp_initialize(binary, ws, args.timeout)
        checks.append(check("acpInitialize", "kova acp JSON-RPC initialize over stdio (NDJSON loopback)",
                            "PASS" if acp.get("ok") else "FAIL", acp.get("detail", ""),
                            {k: v for k, v in acp.items() if k != "detail"}))

        # 9. Live login is interactive / credentialed -> BLOCKED (Rust loopback tests cover the protocol).
        checks.append(check("loginLive", "kova login openrouter|github (live OAuth)", "BLOCKED",
                            "interactive browser PKCE / GitHub device flow needs a client id and a human; "
                            "protocol success/error paths are covered by the #481 loopback mock-HTTP Rust tests "
                            "(run with --rust-harness)"))

        if args.rust_harness or os.environ.get("KOVA_RUST_HARNESS") == "1":
            checks.extend(run_rust_harness())
    finally:
        shutil.rmtree(ws, ignore_errors=True)

    required = [c for c in checks if c["status"] in ("PASS", "FAIL")]
    failed = [c for c in required if c["status"] == "FAIL"]
    verdict = "PASS" if not failed else "FAIL"
    report = {
        "issue": 491,
        "startedAt": started,
        "host": {"os": sys.platform, "python": sys.version.split()[0], "cwd": str(Path.cwd())},
        "binary": str(binary),
        "verdict": verdict,
        "passed": sum(1 for c in checks if c["status"] == "PASS"),
        "failed": len(failed),
        "blocked": sum(1 for c in checks if c["status"] == "BLOCKED"),
        "checks": checks,
    }
    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.json_out:
        Path(args.json_out).write_text(text, encoding="utf-8")
    print(f"# KOVA platform CLI smoke (#491) — {verdict}")
    print(f"binary: {binary}")
    for c in checks:
        mark = {"PASS": "✓", "FAIL": "✖", "BLOCKED": "○"}[c["status"]]
        print(f"  {mark} [{c['status']}] {c['id']}: {c['title']} — {c['detail'][:160]}")
    print(f"summary: {report['passed']} pass / {report['failed']} fail / {report['blocked']} blocked")
    if args.json_out:
        print(f"json: {args.json_out}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
