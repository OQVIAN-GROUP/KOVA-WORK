---
name: bug-reproducer
description: Reproduce a bug with a minimal failing test before editing production code, apply the smallest root-cause fix, and verify zero regressions. Use when diagnosing crashes, wrong behavior, or regressions.
---

# Bug Reproducer

Deterministic test-first debugging workflow.

## Workflow

### 1. Isolate the exact failure

- Read the error message, stack trace, or user screenshot carefully.
- Locate the exact file and line producing the bad behavior using `search_text` or `read_file`.
- Capture the minimal input or state that triggers the bug.

### 2. Write a failing reproduction test

- Add the smallest unit or integration test that asserts the expected behavior.
- Run just that test and confirm it **fails** for the exact reason reported.

### 3. Apply the minimal root-cause fix

- Fix the underlying cause rather than masking symptoms.
- Keep edits scoped strictly to the bug; do not refactor unrelated code.

### 4. Verify & prevent regressions

- Re-run the reproduction test and confirm it passes.
- Run the relevant test suite (`cargo test --lib` or `npm --prefix frontend-upgrade test`) and build/lint checks.
- Report the root cause, changed file(s), and exact test output.
