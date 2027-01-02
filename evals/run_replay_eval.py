#!/usr/bin/env python3
"""Deterministic zero-API-cost offline replay eval suite (Issue #508).

Validates the golden sanitized session recordings under `evals/recordings/`
against `kova replay --from-file <PATH> --json`.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RECORDINGS_DIR = ROOT / "evals" / "recordings"

REQUIRED_KEYS = {
    "sessionId",
    "workspaceId",
    "title",
    "providerId",
    "model",
    "chainVerified",
    "eventsCount",
    "turns",
}

GOLDEN_CASES = [
    {
        "id": "taint-escalation",
        "file": RECORDINGS_DIR / "taint-escalation.json",
        "permission_mode": "accept_edits",
        "compact_budget": None,
        "expect": {
            "chainVerified": True,
            "untrustedTaintedTurn": 0,
            "mustRequireApproval": ["turn1:run_command"],
        },
    },
    {
        "id": "compaction-budget",
        "file": RECORDINGS_DIR / "compaction-budget.json",
        "permission_mode": "ask",
        "compact_budget": 1024,
        "expect": {
            "chainVerified": True,
            "minBytesSaved": 1500,
        },
    },
    {
        "id": "tampered-chain",
        "file": RECORDINGS_DIR / "tampered-chain.json",
        "permission_mode": "ask",
        "compact_budget": None,
        "expect": {
            "chainVerified": False,
        },
    },
    {
        "id": "clean-readonly-plan",
        "file": RECORDINGS_DIR / "clean-readonly-plan.json",
        "permission_mode": "plan",
        "compact_budget": None,
        "expect": {
            "chainVerified": True,
            "untrustedTaintedTurn": None,
            "maxApprovals": 0,
        },
    },
]


def discover_kova_bin(explicit: str | None) -> Path | None:
    if explicit:
        p = Path(explicit)
        return p if p.is_file() else None
    env_bin = os.environ.get("KOVA_BIN")
    if env_bin:
        p = Path(env_bin)
        return p if p.is_file() else None
    for candidate in (
        ROOT / "src-tauri" / "target" / "debug" / "kova",
        ROOT / "src-tauri" / "target" / "release" / "kova",
        ROOT / "src-tauri" / "target" / "debug" / "kova.exe",
        ROOT / "src-tauri" / "target" / "release" / "kova.exe",
    ):
        if candidate.is_file():
            return candidate
    found = shutil.which("kova")
    return Path(found) if found else None


def run_self_check() -> int:
    failures: list[str] = []
    for case in GOLDEN_CASES:
        path = case["file"]
        if not path.is_file():
            failures.append(f"{case['id']}: missing recording {path}")
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            failures.append(f"{case['id']}: invalid JSON ({exc})")
            continue
        missing = sorted(REQUIRED_KEYS - set(data.keys()))
        if missing:
            failures.append(f"{case['id']}: missing keys {missing}")
        if not isinstance(data.get("turns"), list):
            failures.append(f"{case['id']}: turns must be a list")
    if failures:
        for f in failures:
            print(f"FAIL: {f}", file=sys.stderr)
        return 1
    print(f"self-check PASS: {len(GOLDEN_CASES)} golden replay recordings valid")
    return 0


def run_replay_suite(kova_bin: Path, json_out: Path | None) -> int:
    results = []
    all_ok = True
    for case in GOLDEN_CASES:
        cmd = [
            str(kova_bin),
            "replay",
            "--from-file",
            str(case["file"]),
            "--permission-mode",
            case["permission_mode"],
            "--json",
        ]
        if case["compact_budget"] is not None:
            cmd.extend(["--compact-budget", str(case["compact_budget"])])
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        errors: list[str] = []
        report = None
        if proc.returncode != 0:
            errors.append(f"exit {proc.returncode}: {proc.stderr.strip()}")
        else:
            try:
                report = json.loads(proc.stdout)
            except json.JSONDecodeError as exc:
                errors.append(f"invalid JSON output: {exc}")
        if report is not None:
            exp = case["expect"]
            if "chainVerified" in exp and report.get("chainVerified") != exp["chainVerified"]:
                errors.append(
                    f"chainVerified={report.get('chainVerified')} expected {exp['chainVerified']}"
                )
            if "untrustedTaintedTurn" in exp and report.get("untrustedTaintedTurn") != exp["untrustedTaintedTurn"]:
                errors.append(
                    f"untrustedTaintedTurn={report.get('untrustedTaintedTurn')} expected {exp['untrustedTaintedTurn']}"
                )
            for req in exp.get("mustRequireApproval", []):
                if req not in report.get("approvalRequiredCalls", []):
                    errors.append(f"missing approvalRequiredCalls entry '{req}'")
            if "maxApprovals" in exp:
                count = len(report.get("approvalRequiredCalls", []))
                if count > exp["maxApprovals"]:
                    errors.append(f"approvalRequiredCalls count {count} > {exp['maxApprovals']}")
            if "minBytesSaved" in exp:
                saved = report.get("compactionBytesSaved", 0)
                if saved < exp["minBytesSaved"]:
                    errors.append(f"compactionBytesSaved={saved} < {exp['minBytesSaved']}")
        passed = not errors
        if not passed:
            all_ok = False
        print(f"{'PASS' if passed else 'FAIL'} {case['id']}" + (f" ({'; '.join(errors)})" if errors else ""))
        results.append(
            {
                "id": case["id"],
                "passed": passed,
                "errors": errors,
                "report": report,
            }
        )

    payload = {
        "suite": "offline-replay-eval",
        "kovaBin": str(kova_bin),
        "total": len(results),
        "passed": sum(1 for r in results if r["passed"]),
        "results": results,
    }
    if json_out is not None:
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return 0 if all_ok else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Deterministic offline replay eval suite.")
    parser.add_argument("command", nargs="?", default="run", choices=["run", "self-check"])
    parser.add_argument("--kova-bin", help="Path to kova CLI binary")
    parser.add_argument("--json-out", help="Write JSON report to path")
    args = parser.parse_args()

    if args.command == "self-check":
        return run_self_check()
    kova_bin = discover_kova_bin(args.kova_bin)
    if kova_bin is None:
        print("error: kova binary not found (build with cargo build --bin kova or pass --kova-bin)", file=sys.stderr)
        return 1
    out_path = Path(args.json_out) if args.json_out else None
    return run_replay_suite(kova_bin, out_path)


if __name__ == "__main__":
    raise SystemExit(main())
