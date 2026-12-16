#!/usr/bin/env python3
"""Lightweight sentinel script that watches a code-reviewer background job file
and prints the concise structured review summary to stdout as soon as it ends.

Exit codes:
  0 - job finished (done or cancelled)
  1 - job failed, owner server exited unexpectedly, or invalid/missing job file
"""

import argparse
import ctypes
import json
import os
import re
import sys
import time
from pathlib import Path

SAFE_JOB_RE = re.compile(r"^[a-zA-Z0-9_-]{4,80}$")


def configure_stdio() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    if hasattr(sys.stderr, "reconfigure"):
        try:
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def default_data_dir() -> Path:
    env_dir = os.environ.get("CODE_REVIEWER_DATA_DIR") or os.environ.get("PLUGIN_DATA")
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".gemini" / "antigravity" / "plugin_data" / "code-reviewer"


def read_job_json(job_path: Path):
    try:
        raw = job_path.read_text(encoding="utf-8")
        if not raw.strip():
            return None
        return json.loads(raw)
    except (OSError, json.JSONDecodeError):
        return None


def is_pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return True
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            # Error 5 (ACCESS_DENIED) means process exists; Error 87 means non-existent
            return ctypes.get_last_error() == 5
        try:
            exit_code = ctypes.c_ulong()
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return exit_code.value == STILL_ACTIVE
            return True
        finally:
            kernel32.CloseHandle(handle)
    else:
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        except OSError:
            return False


def main() -> int:
    configure_stdio()
    parser = argparse.ArgumentParser(description="Wait for a code-reviewer job to finish.")
    parser.add_argument("job_id", help="Background review job ID (e.g. job_a1b2c3d4e5)")
    parser.add_argument("--data-dir", dest="data_dir", default=None, help="Plugin data directory")
    parser.add_argument("--interval", type=float, default=1.0, help="Poll interval in seconds (default 1.0)")
    args = parser.parse_args()

    if not SAFE_JOB_RE.match(args.job_id):
        print(f"Invalid job_id: {args.job_id}")
        return 1

    data_dir = Path(args.data_dir) if args.data_dir else default_data_dir()
    job_path = data_dir / "jobs" / f"{args.job_id}.json"
    interval = max(0.2, min(5.0, args.interval))

    missing_grace_deadline = time.monotonic() + 10.0
    dead_owner_since = None
    consecutive_malformed = 0

    while True:
        if not job_path.exists():
            if time.monotonic() > missing_grace_deadline:
                print(f"Review job not found: {args.job_id} ({job_path})")
                return 1
            time.sleep(interval)
            continue

        data = read_job_json(job_path)
        if not isinstance(data, dict):
            consecutive_malformed += 1
            if consecutive_malformed >= 10:
                print(f"FAILED: 任务状态文件损坏\nUnable to parse {job_path}\n[job_id: {args.job_id}]")
                return 1
            time.sleep(interval)
            continue
        consecutive_malformed = 0

        status = data.get("status")
        if status == "done":
            compact = data.get("compact_text")
            review_id = str(data.get("review_id") or "").strip()
            session_id = str(data.get("session_id") or "").strip()
            report_path = str(data.get("report_path") or "").strip()
            if isinstance(compact, str) and compact.strip():
                text = compact.strip()
                if session_id and session_id not in text:
                    text += f"\nSession: {session_id}"
                elif review_id and review_id not in text:
                    text += f"\nReview ID: {review_id}"
                if report_path and report_path.replace("\\", "/") not in text.replace("\\", "/"):
                    text += f"\nFull Report: {report_path.replace(chr(92), '/')}"
                print(text)
            else:
                verdict = str(data.get("verdict", "done")).upper()
                summary = data.get("summary", "")
                out = [f"Verdict: {verdict}", f"Review ID: {session_id or review_id}"]
                if report_path:
                    out.append(f"Full Report: {report_path.replace(chr(92), '/')}")
                out.append(f"Summary: {summary}")
                print("\n".join(out))
            return 0

        if status == "cancelled":
            step = data.get("cancelled_at_step") or data.get("step") or 0
            elapsed_s = (data.get("elapsed_ms") or 0) / 1000.0
            print(f"Review cancelled at step {step} ({elapsed_s:.1f} s). [job_id: {args.job_id}]")
            return 0

        if status == "failed":
            title = data.get("error_title") or "Cross-review failed"
            detail = str(data.get("error") or "Unknown error")
            if len(detail) > 600:
                detail = detail[:597].rstrip() + "…"
            print(f"FAILED: {title}\n{detail}\n[job_id: {args.job_id}]")
            return 1

        if status != "running":
            print(f"FAILED: 未知任务状态 ({status})\n[job_id: {args.job_id}]")
            return 1

        # Liveness guard: if the owning MCP server process died while job stayed 'running', exit cleanly
        owner_pid = data.get("owner_pid")
        if isinstance(owner_pid, int) and owner_pid > 0:
            if not is_pid_alive(owner_pid):
                if dead_owner_since is None:
                    dead_owner_since = time.monotonic()
                elif time.monotonic() - dead_owner_since >= 2.0:
                    print(
                        f"FAILED: 后台任务中断\n"
                        f"MCP Server process (PID {owner_pid}) exited before job completed.\n"
                        f"[job_id: {args.job_id}]"
                    )
                    return 1
            else:
                dead_owner_since = None
        else:
            # Legacy running record without owner_pid: do not wait forever if stale > 30 minutes
            try:
                mtime_age = time.time() - job_path.stat().st_mtime
                if mtime_age > 1800:
                    print(f"FAILED: 后台任务超时失联\nStale job file without owner_pid.\n[job_id: {args.job_id}]")
                    return 1
            except OSError:
                pass

        time.sleep(interval)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("Wait interrupted.")
        sys.exit(130)
