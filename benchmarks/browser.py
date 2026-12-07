"""Optional Node/CDP bridge for the separately labelled browser-assisted track."""
import asyncio
import json
import os
import hashlib
from pathlib import Path


class BrowserBridge:
    async def start(self, endpoint, directory):
        root = Path(__file__).resolve().parents[1]
        script = Path(os.environ.get("CU_BENCH_BROWSER_BRIDGE", root / ".context/benchmark-browser.mjs"))
        if not script.is_file():
            raise RuntimeError("Build the Node browser bridge before browser-assisted evaluation")
        (directory / "browser-bridge.sha256").write_text(hashlib.sha256(script.read_bytes()).hexdigest() + "\n")
        self.log = (directory / "browser-stderr.log").open("wb")
        self.process = await asyncio.create_subprocess_exec(
            os.environ.get("CU_BENCH_NODE", "node"), str(script), "--endpoint", endpoint,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=self.log, limit=16 * 1024 * 1024,
            # CDP belongs to the remote sandbox. The host's physical DISPLAY
            # must not be inferred as the browser's input authority.
            env={**os.environ, "DISPLAY": "", "WAYLAND_DISPLAY": ""})
        self.sequence = 0
        try:
            ready = json.loads(await asyncio.wait_for(self.process.stdout.readline(), 30))
            if ready.get("method") != "ready":
                raise RuntimeError("Browser bridge did not attach to the isolated browser")
        except BaseException:
            await self.close()
            raise
        return self

    async def call(self, args):
        self.sequence += 1
        self.process.stdin.write((json.dumps({"id": self.sequence, "args": args}) + "\n").encode())
        await self.process.stdin.drain()
        response = json.loads(await asyncio.wait_for(self.process.stdout.readline(), 40))
        if response.get("id") != self.sequence:
            raise RuntimeError("Browser response correlation failed; do not replay the action")
        if "error" in response:
            raise RuntimeError(response["error"])
        return response["result"]

    async def close(self):
        if self.process.returncode is None:
            self.process.stdin.close()
            try:
                await asyncio.wait_for(self.process.wait(), 5)
            except asyncio.TimeoutError:
                self.process.kill()
                await self.process.wait()
        self.log.close()
