"""Inventory every development attempt and verify an explicitly selected batch.

Never selects the best retry or labels exploratory coverage as pass@1.
"""
import argparse
import json
from pathlib import Path


def load(path):
    return json.loads(path.read_text()) if path.is_file() else None


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--root", type=Path, default=Path(".context"))
parser.add_argument("--batch", type=Path, required=True)
parser.add_argument("--output", type=Path, required=True)
args = parser.parse_args()
attempts = []
for path in sorted(args.root.glob("cua-*/*/result.json")):
    result = load(path)
    log = path.parent / "task_0_agent_logs"
    agent = load(log / "attempt.json") or {}
    fixture = load(log / "fixture-provenance.json")
    bundle = log / "driver-bundle.sha256"
    exception = result.get("exception_info") or {}
    attempts.append({
        "result": str(path), "batch": str(path.parent.parent),
        "task": result.get("task_name"), "variant": result.get("variant"),
        "status": result.get("status"), "reward": result.get("reward"),
        "error": result.get("error") or exception.get("exception_message"),
        "model": agent.get("model"), "effort": agent.get("effort"),
        "track": agent.get("track"), "maxSteps": agent.get("maxSteps"),
        "steps": agent.get("steps"), "durationMs": agent.get("durationMs"),
        "agentConfigurationSha256": agent.get("agentConfigurationSha256"),
        "driverBundleSha256": bundle.read_text().strip() if bundle.is_file() else None,
        "imageDigest": result.get("image_digest"),
        "fixturePatch": fixture,
        "harnessAudit": agent.get("harnessAudit"),
    })
batch = [a for a in attempts if Path(a["batch"]).resolve() == args.batch.resolve()]
if len(batch) != 13 or len({(a["task"], a["variant"]) for a in batch}) != 13:
    raise ValueError("The selected batch must contain exactly thirteen distinct task variants")
fixed = ["model", "effort", "maxSteps", "agentConfigurationSha256", "driverBundleSha256", "imageDigest"]
for field in fixed:
    if any(a[field] is None for a in batch) or len({a[field] for a in batch}) != 1:
        raise ValueError("Mixed or missing batch configuration: " + field)
if len({json.dumps(a["fixturePatch"], sort_keys=True) for a in batch}) != 1:
    raise ValueError("Mixed fixture provenance")
verified = {key: batch[0][key] for key in fixed}
verified.update({"path": str(args.batch), "tasks": 13,
                 "passed": sum(a["reward"] == 1 for a in batch),
                 "meanRewardAllTasks": sum(a["reward"] or 0 for a in batch) / 13,
                 "fixturePatch": batch[0]["fixturePatch"],
                 "note": "One batch, one attempt per variant. Disclosed fixture patch; not unmodified upstream results."})
odysseys = []
for directory in sorted(args.root.glob("odysseys2-*")):
    if not directory.is_dir():
        continue
    manifest = load(directory / "manifest.json")
    if not manifest:
        continue
    agent = load(directory / "attempt.json")
    grades = []
    for grade_path in sorted(directory.glob("grade*.json")):
        grade = load(grade_path)
        if grade:
            grades.append({"path": str(grade_path), "score": grade["score"],
                           "protocol": grade.get("protocol", "independent-passive-judge"),
                           "judgeModel": grade.get("judgeModel"),
                           "judgeEffort": grade.get("judgeEffort")})
    odysseys.append({"path": str(directory), "manifest": manifest,
                     "finished": agent is not None, "attempt": agent, "grades": grades,
                     "coverageAudit": load(directory / "coverage-audit.json"),
                     "qualityReview": load(directory / "quality-review.json"),
                     "gradingFailures": [load(path) for path in sorted(directory.glob("judge-failed-*.json"))]})
report = {"officialReproduction": False, "verifiedBasicBatch": verified,
          "note": "Development results. All completed Cua attempt results are inventoried; no best-retry score is reported. Two interrupted attempts in cua-basic-codex-opcode have trajectories but no evaluator result. Odysseys2 task pilots and different judge protocols are separate from aggregate leaderboard scores.",
          "cuaAttempts": attempts, "odysseys2Attempts": odysseys}
args.output.write_text(json.dumps(report, indent=2))
print(json.dumps({"basicPassed": verified["passed"], "basicTasks": 13,
                  "fixturePatched": bool(verified["fixturePatch"]), "recordedCuaAttempts": len(attempts)}))
