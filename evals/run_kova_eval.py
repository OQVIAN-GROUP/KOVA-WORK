#!/usr/bin/env python3
"""KOVA-native multi-model coding eval runner (Python 3 stdlib only).

Drives the reproducible coding-task suite in evals/tasks/ through `kova run --json`
and produces a side-by-side JSON + Markdown scoreboard.

Usage:
    python3 evals/run_kova_eval.py self-check
    python3 evals/run_kova_eval.py run --targets openai-api:gpt-5,anthropic-api:claude-sonnet-4-5 --kova-bin ./src-tauri/target/release/kova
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
from typing import Any

EVALS_DIR = Path(__file__).resolve().parent
RUN_EVALS_PY = EVALS_DIR / "run_evals.py"


def list_tasks() -> list[dict[str, Any]]:
    proc = subprocess.run(
        [sys.executable, str(RUN_EVALS_PY), "list", "--json"],
        capture_output=True,
        text=True,
        check=True,
    )
    data = json.loads(proc.stdout)
    return data if isinstance(data, list) else data.get("tasks", [])


def parse_ndjson_telemetry(stdout: str) -> dict[str, Any]:
    turns = 0
    input_tokens = 0
    output_tokens = 0
    cache_read_tokens = 0
    error = None
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(ev.get("turns"), int):
            turns = max(turns, ev["turns"])
        usage = ev.get("usage")
        if isinstance(usage, dict):
            input_tokens = max(input_tokens, int(usage.get("inputTokens") or usage.get("input_tokens") or 0))
            output_tokens = max(output_tokens, int(usage.get("outputTokens") or usage.get("output_tokens") or 0))
            cache_read_tokens = max(cache_read_tokens, int(usage.get("cacheReadTokens") or usage.get("cache_read_tokens") or 0))
        if ev.get("type") == "error" and ev.get("error"):
            error = str(ev["error"])
    total_input_all = input_tokens + cache_read_tokens
    cache_hit_pct = round(cache_read_tokens / total_input_all * 100.0, 2) if total_input_all else 0.0
    return {
        "turns": turns,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cacheReadTokens": cache_read_tokens,
        "cacheHitRatePct": cache_hit_pct,
        "error": error,
    }


def format_markdown_table(results: list[dict[str, Any]]) -> str:
    lines = [
        "| Target | Task | Pass | Turns | Input Tok | Cache Tok | Hit % | Output Tok | Time (s) | Note |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ]
    for r in results:
        status = "PASS" if r["passed"] else "FAIL"
        note = (r.get("error") or "").replace("\n", " ")[:80]
        lines.append(
            f"| `{r['target']}` | `{r['taskId']}` | {status} | {r['turns']} | "
            f"{r['inputTokens']} | {r['cacheReadTokens']} | {r['cacheHitRatePct']}% | {r['outputTokens']} | "
            f"{r['elapsedSec']:.1f} | {note} |"
        )
    return "\n".join(lines) + "\n"


def run_eval_case(kova_bin: str, provider: str, model: str, task: dict[str, Any]) -> dict[str, Any]:
    task_id = task["id"]
    prompt = task.get("prompt", f"Complete the coding task in this directory ({task_id}).")
    target = f"{provider}:{model}"
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"kova-eval-{task_id}-"))
    try:
        subprocess.run(
            [sys.executable, str(RUN_EVALS_PY), "prepare", task_id, str(tmp_dir)],
            capture_output=True,
            text=True,
            check=True,
        )
        t0 = time.monotonic()
        proc = subprocess.run(
            [
                kova_bin,
                "run",
                "--cwd",
                str(tmp_dir),
                "--provider",
                provider,
                "--model",
                model,
                "--permission-mode",
                "bypass",
                "--json",
                prompt,
            ],
            capture_output=True,
            text=True,
            timeout=300,
        )
        elapsed = time.monotonic() - t0
        telemetry = parse_ndjson_telemetry(proc.stdout)
        verify = subprocess.run(
            [sys.executable, str(RUN_EVALS_PY), "verify", task_id, str(tmp_dir)],
            capture_output=True,
            text=True,
        )
        return {
            "target": target,
            "provider": provider,
            "model": model,
            "taskId": task_id,
            "passed": verify.returncode == 0,
            "turns": telemetry["turns"],
            "inputTokens": telemetry["inputTokens"],
            "cacheReadTokens": telemetry["cacheReadTokens"],
            "cacheHitRatePct": telemetry["cacheHitRatePct"],
            "outputTokens": telemetry["outputTokens"],
            "elapsedSec": round(elapsed, 2),
            "error": telemetry["error"] or ("" if verify.returncode == 0 else "verify failed"),
        }
    except Exception as exc:
        return {
            "target": target,
            "provider": provider,
            "model": model,
            "taskId": task_id,
            "passed": False,
            "turns": 0,
            "inputTokens": 0,
            "cacheReadTokens": 0,
            "cacheHitRatePct": 0.0,
            "outputTokens": 0,
            "elapsedSec": 0.0,
            "error": str(exc),
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def cmd_self_check() -> int:
    tasks = list_tasks()
    assert len(tasks) >= 1, "expected at least one task in evals/tasks/"
    sample = parse_ndjson_telemetry(
        '{"type":"progress","turns":2,"usage":{"inputTokens":120,"outputTokens":40,"cacheReadTokens":80}}\n'
        '{"type":"final","text":"done"}\n'
    )
    assert sample["turns"] == 2
    assert sample["inputTokens"] == 120
    assert sample["outputTokens"] == 40
    assert sample["cacheReadTokens"] == 80
    assert sample["cacheHitRatePct"] == 40.0
    table = format_markdown_table(
        [
            {
                "target": "example:model",
                "taskId": tasks[0]["id"],
                "passed": True,
                "turns": 2,
                "inputTokens": 120,
                "cacheReadTokens": 80,
                "cacheHitRatePct": 40.0,
                "outputTokens": 40,
                "elapsedSec": 1.2,
                "error": "",
            }
        ]
    )
    assert "PASS" in table and tasks[0]["id"] in table
    print(f"self-check ok ({len(tasks)} tasks discovered)")
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    all_tasks = list_tasks()
    if args.tasks:
        wanted = {t.strip() for t in args.tasks.split(",") if t.strip()}
        tasks = [t for t in all_tasks if t.get("id") in wanted]
    else:
        tasks = all_tasks
    if not tasks:
        print("No matching tasks found.", file=sys.stderr)
        return 2
    targets = [t.strip() for t in args.targets.split(",") if ":" in t]
    if not targets:
        print("--targets must contain provider:model pairs", file=sys.stderr)
        return 2
    results = []
    for target in targets:
        provider, model = target.split(":", 1)
        for task in tasks:
            results.append(run_eval_case(args.kova_bin, provider, model, task))
    md = format_markdown_table(results)
    print(md)
    if args.out_dir:
        out_dir = Path(args.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        stamp = int(time.time())
        (out_dir / f"kova-eval-{stamp}.json").write_text(
            json.dumps({"results": results}, indent=2), encoding="utf-8"
        )
        (out_dir / f"kova-eval-{stamp}.md").write_text(md, encoding="utf-8")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="KOVA-native multi-model eval runner")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("self-check", help="Validate task discovery and telemetry parsing")
    run_p = sub.add_parser("run", help="Run tasks via kova CLI")
    run_p.add_argument("--targets", required=True, help="Comma-separated provider:model list")
    run_p.add_argument("--kova-bin", default=shutil.which("kova") or "kova", help="Path to kova binary")
    run_p.add_argument("--tasks", default="", help="Optional comma-separated task ids")
    run_p.add_argument("--out-dir", default="", help="Optional directory to save JSON + Markdown report")
    args = parser.parse_args()
    if args.command == "self-check":
        return cmd_self_check()
    return cmd_run(args)


if __name__ == "__main__":
    raise SystemExit(main())
