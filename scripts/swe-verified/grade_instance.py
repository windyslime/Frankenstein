#!/usr/bin/env python3
"""Official SWE-bench 5.0.2 single-instance Docker grader.

Applies ONLY the candidate model.patch onto a fresh container of the task image,
runs the official instance eval_script (which injects official test_patch and runs
the official test suite), and grades with swebench.harness.grading.get_eval_report.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from swebench.harness.constants import APPLY_PATCH_FAIL, APPLY_PATCH_PASS, END_TEST_OUTPUT, START_TEST_OUTPUT
from swebench.harness.grading import get_eval_report
from swebench.harness.run_evaluation import GIT_APPLY_CMDS
from swebench.harness.utils import make_test_spec


def run_docker(args: list[str], timeout: int = 600) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def grade_instance(
    dataset_path: Path,
    instance_id: str,
    image: str,
    patch_path: Path | None,
    out_dir: Path,
    timeout_sec: int = 300,
) -> dict:
    rows = json.loads(dataset_path.read_text(encoding="utf-8"))
    instance = next((r for r in rows if r["instance_id"] == instance_id), None)
    if instance is None:
        raise ValueError(f"Instance not found: {instance_id}")

    spec = make_test_spec({**instance, "image": image})
    out_dir.mkdir(parents=True, exist_ok=True)
    patch_text = patch_path.read_text(encoding="utf-8") if patch_path and patch_path.exists() else ""

    cid = None
    try:
        started = run_docker(
            [
                "run",
                "-d",
                "--pull=never",
                "--network",
                "none",
                "--memory=4g",
                "--cpus=2",
                "--pids-limit=512",
                "--rm",
                "--entrypoint=/bin/bash",
                image,
                "-c",
                "exec sleep 3600",
            ],
            timeout=60,
        )
        if started.returncode != 0:
            raise RuntimeError(f"docker run failed: {started.stderr.strip()}")
        cid = started.stdout.strip()

        log_parts: list[str] = []
        patch_applied = True
        if patch_text.strip():
            with tempfile.NamedTemporaryFile("w", suffix=".patch", delete=False, encoding="utf-8") as tf:
                tf.write(patch_text)
                tmp_patch = tf.name
            try:
                cp_res = run_docker(["cp", tmp_patch, f"{cid}:/tmp/patch.diff"], timeout=30)
                if cp_res.returncode != 0:
                    raise RuntimeError(f"docker cp patch failed: {cp_res.stderr}")
            finally:
                os.unlink(tmp_patch)

            patch_applied = False
            for idx, apply_cmd in enumerate(GIT_APPLY_CMDS):
                if idx > 0:
                    run_docker(
                        ["exec", "-w", "/testbed", cid, "/bin/bash", "-c", "git checkout -- . && git clean -fd"],
                        timeout=30,
                    )
                res = run_docker(
                    ["exec", "-w", "/testbed", cid, "/bin/bash", "-c", f"{apply_cmd} /tmp/patch.diff"],
                    timeout=30,
                )
                if res.returncode == 0:
                    log_parts.append(f"{APPLY_PATCH_PASS}:\n{res.stdout}\n{res.stderr}\n")
                    patch_applied = True
                    break
                log_parts.append(f"apply attempt {idx} ({apply_cmd}) rc={res.returncode}: {res.stderr}\n")
            if not patch_applied:
                log_parts.append(f"{APPLY_PATCH_FAIL}\n")
        else:
            log_parts.append(f"{APPLY_PATCH_PASS}: (empty patch)\n")

        eval_script = "\n".join(spec.eval_script_list) + "\n"
        with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False, encoding="utf-8") as ef:
            ef.write(eval_script)
            tmp_eval = ef.name
        try:
            cp_eval = run_docker(["cp", tmp_eval, f"{cid}:/eval.sh"], timeout=30)
            if cp_eval.returncode != 0:
                raise RuntimeError(f"docker cp eval.sh failed: {cp_eval.stderr}")
        finally:
            os.unlink(tmp_eval)

        if patch_applied:
            log_parts.append(f"{START_TEST_OUTPUT}\n")
            try:
                eval_res = run_docker(
                    ["exec", "-w", "/testbed", cid, "/bin/bash", "/eval.sh"],
                    timeout=timeout_sec,
                )
                log_parts.append(eval_res.stdout)
                if eval_res.stderr:
                    log_parts.append("\n" + eval_res.stderr)
            except subprocess.TimeoutExpired as te:
                log_parts.append(f"\nTESTS_TIMEOUT after {timeout_sec}s\n")
                if te.stdout:
                    log_parts.append(te.stdout if isinstance(te.stdout, str) else te.stdout.decode("utf-8", "replace"))
                if te.stderr:
                    log_parts.append(te.stderr if isinstance(te.stderr, str) else te.stderr.decode("utf-8", "replace"))
                (out_dir / "verifier.log").write_text("".join(log_parts), encoding="utf-8")
                raise RuntimeError("Official verifier timed out, keep the patch for regrading") from te
            if eval_res.returncode in (125, 126, 127, 137):
                (out_dir / "verifier.log").write_text("".join(log_parts), encoding="utf-8")
                raise RuntimeError(f"Verifier infrastructure exit {eval_res.returncode}")
            log_parts.append(f"\n{END_TEST_OUTPUT}\n")

        test_log_path = out_dir / "verifier.log"
        test_log_path.write_text("".join(log_parts), encoding="utf-8")

        pred = {
            "instance_id": instance_id,
            "model_name_or_path": "frankenstein",
            "model_patch": patch_text,
        }
        report = get_eval_report(
            test_spec=spec,
            prediction=pred,
            test_log_path=str(test_log_path),
            include_tests_status=True,
        )
        if instance_id not in report or not isinstance(report[instance_id].get("resolved"), bool):
            raise RuntimeError("Official grader returned no decision")
        entry = report[instance_id]
        tests_status = entry.get("tests_status", {})
        f2p = tests_status.get("FAIL_TO_PASS", {})
        p2p = tests_status.get("PASS_TO_PASS", {})
        summary = {
            "instance_id": instance_id,
            "image": image,
            "patch_exists": bool(entry.get("patch_exists", False)),
            "patch_successfully_applied": bool(entry.get("patch_successfully_applied", False)),
            "resolved": bool(entry.get("resolved", False)),
            "score": 1 if entry.get("resolved", False) else 0,
            "f2p_pass": len(f2p.get("success", [])),
            "f2p_fail": len(f2p.get("failure", [])),
            "p2p_pass": len(p2p.get("success", [])),
            "p2p_fail": len(p2p.get("failure", [])),
            "report": entry,
        }
        (out_dir / "eval_report.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
        return summary
    finally:
        if cid:
            subprocess.run(["docker", "rm", "-f", cid], capture_output=True, timeout=30)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--instance-id", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--patch", default="")
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--timeout", type=int, default=300)
    args = parser.parse_args()
    summary = grade_instance(
        dataset_path=Path(args.dataset),
        instance_id=args.instance_id,
        image=args.image,
        patch_path=Path(args.patch) if args.patch else None,
        out_dir=Path(args.out_dir),
        timeout_sec=args.timeout,
    )
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
