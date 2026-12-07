"""Independent, bounded Odysseys2 pilot on a caller-owned disposable sandbox.

Run as python -m benchmarks.odysseys_pilot. The public original runner is not
released, so this records evidence without claiming leaderboard equivalence.
"""
import argparse
import asyncio
import hashlib
import json
from pathlib import Path
import shlex
import uuid

from cua_sandbox import Sandbox
from cua_bench.computers.remote import RemoteDesktopSession
from .cua_agent import CurrentCodex


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sandbox", required=True, help="Owned disposable sandbox ID")
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--task-id", default="cmub-001")
    parser.add_argument("--model", required=True)
    parser.add_argument("--effort", default="medium")
    parser.add_argument("--max-steps", type=int, default=40)
    parser.add_argument("--timeout-seconds", type=int, default=480)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--browser-assisted", action="store_true", help="Separate DOM/CDP track; never label as native screenshot-only")
    args = parser.parse_args()
    raw = args.dataset.read_bytes()
    dataset = json.loads(raw)
    if dataset.get("name") != "Odysseys2" or not 1 <= args.max_steps <= 1000 or not 1 <= args.timeout_seconds <= 7200:
        parser.error("Invalid dataset or pilot budget")
    task = next(t for t in dataset["tasks"] if t["id"] == args.task_id)
    args.output.mkdir(mode=0o700, parents=False)
    manifest = dict(suite="Odysseys2", version=dataset["version"],
                    datasetSha256=hashlib.sha256(raw).hexdigest(), taskId=task["id"],
                    model=args.model, effort=args.effort, maxSteps=args.max_steps,
                    timeoutSeconds=args.timeout_seconds, officialReproduction=False,
                    judge="not run", score=None,
                    track="browser-assisted" if args.browser_assisted else "native-screenshot-only")
    (args.output / "manifest.json").write_text(json.dumps(manifest, indent=2))
    sandbox = await Sandbox.connect(args.sandbox)
    session = RemoteDesktopSession.attach(sandbox, strict_exit_codes=True)
    agent = CurrentCodex(model=args.model, effort=args.effort,
                         max_steps=args.max_steps, timeout_s=args.timeout_seconds)
    profile = "/tmp/odysseys-profile-" + uuid.uuid4().hex
    argv = ["chromium", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
            "--no-default-browser-check", "--start-maximized", "--user-data-dir=" + profile,
            task["start_url"]]
    if args.browser_assisted:
        argv.insert(1, "--remote-debugging-port=9222")
    # Environment setup only. The agent receives screenshots, never shell/DOM.
    pid_file = profile + ".pid"
    await agent.shell(session, "nohup " + shlex.join(argv) + " >/tmp/odysseys-browser.log 2>&1 </dev/null & echo $! > " + shlex.quote(pid_file))
    tunnel = None
    try:
        await asyncio.sleep(3)
        if args.browser_assisted:
            tunnel = await sandbox.tunnel.forward(9222)
            agent.browser_endpoint = tunnel.url
        await agent.perform_task("Starting URL: " + task["start_url"] + "\n" + task["instruction"],
                                 session, logging_dir=str(args.output))
    finally:
        if tunnel:
            await tunnel.close()
        await agent.shell(session, shlex.join(["python3", "-c",
            "import os,signal,sys;os.kill(int(open(sys.argv[1]).read()),signal.SIGTERM)", pid_file]), check=False)
        await session.close()


if __name__ == "__main__":
    asyncio.run(main())
