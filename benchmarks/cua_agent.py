"""Use the identical Codex screenshot agent with Cua or Opcode execution.

cb run dataset cua-bench-basic --agent-import-path benchmarks.cua_agent:CurrentCodex \
  --model gpt-6.1-sol --max-steps 100 --max-variants 1

For Opcode, preinstall its broker in the SAME task sandbox and provide
opcode_credential=/private/scoped-agent.json (a sandbox path, never a host token).
No model API keys or login files are copied into the sandbox.
"""
import asyncio
import base64
import io
import json
import os
from pathlib import Path
import shlex
import tarfile
import uuid
import hashlib
from PIL import Image
import cua_bench as cb
from cua_bench.agents import BaseAgent, AgentResult, FailureMode
from .browser import BrowserBridge


class OpcodeRpcError(RuntimeError):
    def __init__(self, error):
        self.code = error.get("code", "unknown")
        super().__init__(json.dumps(error))


class CurrentCodex(BaseAgent):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.model = kwargs.get("model") or os.environ.get("CU_BENCH_MODEL")
        if not self.model:
            raise ValueError("Specify an exact --model; this adapter never silently changes models.")
        self.effort = kwargs.get("effort") or os.environ.get("CU_BENCH_EFFORT", "medium")
        self.max_steps = int(kwargs.get("max_steps", 100))
        self.timeout = int(kwargs.get("timeout_s", 3600))
        self.driver = kwargs.get("driver") or os.environ.get("CU_BENCH_DRIVER", "cua")
        if self.driver not in ("cua", "opcode"):
            raise ValueError("driver must be cua or opcode")
        self.credential = kwargs.get("opcode_credential") or os.environ.get("CU_OPCODE_CREDENTIAL")
        self.bundle = kwargs.get("opcode_bundle") or os.environ.get("CU_OPCODE_BUNDLE")
        self.browser_endpoint = kwargs.get("browser_endpoint")
        if self.driver == "opcode" and not self.credential and not self.bundle:
            raise ValueError("Opcode requires a scoped credential in the task's own sandbox.")
        self.command = shlex.split(kwargs.get("opcode_command") or os.environ.get("CU_OPCODE_COMMAND", "cu desktop-api"))

    async def shell(self, session, command, check=True, timeout=30):
        result = await session.run_command(command, check=False, timeout=timeout)
        code = result.get("exit_code", result.get("return_code", 0))
        if check and code != 0:
            raise RuntimeError(f"Benchmark setup command failed (exit {code}): {result.get('stderr', '')[:2000]}")
        return result

    async def bootstrap_opcode(self, session):
        """Install only driver binaries into this task's own disposable sandbox."""
        bundle = Path(self.bundle).resolve()
        with tarfile.open(bundle, "r:gz") as archive:
            members = archive.getmembers()
            if {m.name for m in members} != {"cu-desktop", "cu-x11"} or not all(m.isfile() for m in members):
                raise ValueError("Opcode benchmark bundle must contain only cu-desktop and cu-x11 regular files")
        directory = "/tmp/opcode-bench-" + uuid.uuid4().hex
        await self.shell(session, shlex.join(["mkdir", "-m", "700", directory]))
        chunks = []
        with bundle.open("rb") as source:
            while data := source.read(2 * 1024 * 1024):
                path = f"{directory}/part-{len(chunks):04d}"
                await session.sandbox.files.write_bytes(path, data)
                chunks.append(path)
        await self.shell(session, "cat " + " ".join(map(shlex.quote, chunks)) + " | tar -xz -C " + shlex.quote(directory))
        # The environment owns the display. Never start or choose another desktop.
        env = json.loads((await self.shell(session, shlex.join(["python3", "-c",
            "import json,os;print(json.dumps(dict(display=os.environ.get('DISPLAY'),authority=os.environ.get('XAUTHORITY'),uid=os.getuid())))"])))['stdout'])
        if not env["display"]:
            raise RuntimeError("The benchmark sandbox did not expose its display")
        config = {**{k: v for k, v in env.items() if v is not None}, "generation": uuid.uuid4().hex, "helper": directory + "/cu-x11", "directory": directory + "/data"}
        config_file = directory + "/config.json"
        await session.write_file(config_file, json.dumps(config))
        self.command = [directory + "/cu-desktop"]
        self.credential = directory + "/agent.json"
        self.broker_pid_file = directory + "/broker.pid"
        start = shlex.join([*self.command, "serve", "--config", config_file])
        await self.shell(session, f"nohup {start} > {shlex.quote(directory+'/broker.log')} 2>&1 < /dev/null & echo $! > {shlex.quote(self.broker_pid_file)}")
        for _ in range(100):
            health = await self.shell(session, shlex.join([*self.command, "call", "--method", "health"]), check=False)
            if health.get("exit_code", health.get("return_code", 0)) == 0:
                break
            await asyncio.sleep(0.1)
        else:
            raise RuntimeError("Opcode did not attach to the task sandbox display")
        await self.shell(session, shlex.join([*self.command, "share", "--subject", "benchmark-agent", "--role", "agent", "--output", self.credential]))

    @staticmethod
    def name():
        return "codex-screenshot-comparison"

    async def perform_task(self, task_description, session, logging_dir=None, tracer=None):
        if logging_dir is None:
            raise ValueError("A logging directory is required for benchmark evidence.")
        directory = Path(logging_dir)
        directory.mkdir(parents=True, exist_ok=True)
        task_file = directory / "instruction.txt"
        task_file.write_text(task_description)
        provenance = os.environ.get("CU_BENCH_FIXTURE_MANIFEST")
        if provenance:
            (directory / "fixture-provenance.json").write_text(Path(provenance).read_text())
        if self.bundle:
            (directory / "driver-bundle.sha256").write_text(hashlib.sha256(Path(self.bundle).read_bytes()).hexdigest() + "\n")
        root = Path(__file__).resolve().parents[1]
        script = root / "scripts/benchmark-agent.ts"
        participant = lease = None
        heartbeat_pid = None
        heartbeat_log = None
        browser = None

        async def rpc(method, args):
            # Shell quoting is for the task sandbox, with no task text in code.
            argv = [*self.command, "call", "--credential-file", self.credential,
                    "--method", method, "--args", json.dumps(args)]
            # Command stdout is truncated by the sandbox service. Screenshots
            # must travel through its binary file API, never that text channel.
            path = "/tmp/opcode-reply-" + uuid.uuid4().hex + ".json"
            try:
                response = await self.shell(session, shlex.join(argv) + " > " + shlex.quote(path), check=False, timeout=30)
                if response.get("exit_code", response.get("return_code", 0)) != 0:
                    try:
                        error = json.loads(response.get("stderr", ""))["error"]
                    except (ValueError, KeyError):
                        error = {"code": "transport_error", "message": response.get("stderr", "")[:2000]}
                    raise OpcodeRpcError(error)
                payload = await session.sandbox.files.read_bytes(path)
                return json.loads(payload)
            finally:
                await self.shell(session, shlex.join(["rm", "-f", path]), check=False)

        process = None
        try:
            if self.driver == "opcode":
                if self.bundle:
                    await self.bootstrap_opcode(session)
                participant = (await rpc("presence.join", {"name": "Codex", "role": "agent"}))["id"]
                lease = (await rpc("acquire", {"participantId": participant}))["id"]
                # Renew within the sandbox, independently of screenshot transfer
                # and host command scheduling. Never reacquire an expired lease.
                heartbeat_pid = "/tmp/opcode-heartbeat-" + uuid.uuid4().hex + ".pid"
                heartbeat_log = heartbeat_pid + ".log"
                base = [*self.command, "call", "--credential-file", self.credential]
                commands = [[*base, "--method", "presence.update", "--args", json.dumps({"participantId": participant})],
                            [*base, "--method", "renew", "--args", json.dumps({"leaseId": lease})]]
                loop = """import json,subprocess,sys,time
commands=json.loads(sys.argv[1])
while True:
 for index,command in enumerate(commands):
  for attempt in range(3):
   result=subprocess.run(command,capture_output=True,text=True)
   if result.returncode==0: break
   try: code=json.loads(result.stderr)['error']['code']
   except (ValueError,KeyError): code='transport_error'
   # Only visual presence can be retried. Input is never in this loop.
   if index==0 and code=='overloaded' and attempt<2: time.sleep(.06); continue
   print(result.stderr,flush=True);sys.exit(1)
 time.sleep(2)
"""
                start = shlex.join(["python3", "-u", "-c", loop, json.dumps(commands)])
                await self.shell(session, "nohup " + start + " > " + shlex.quote(heartbeat_log) + " 2>&1 </dev/null & echo $! > " + shlex.quote(heartbeat_pid))
            if self.browser_endpoint:
                if self.driver != "opcode":
                    raise ValueError("The browser-assisted track requires the Opcode-owned desktop")
                browser = await BrowserBridge().start(self.browser_endpoint, directory)
            process = await asyncio.create_subprocess_exec(
                os.environ.get("CU_BUN_PATH", "bun"), str(script),
                "--model", self.model, "--effort", self.effort,
                "--task-file", str(task_file), "--output", str(directory),
                "--max-steps", str(self.max_steps), "--timeout-seconds", str(self.timeout),
                *(["--browser"] if browser else []),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE, limit=16 * 1024 * 1024,
            )
            async def drain_stderr():
                with (directory / "agent-stderr.log").open("wb") as log:
                    while chunk := await process.stderr.read(65536):
                        log.write(chunk)
            stderr = asyncio.create_task(drain_stderr())
            observation = None
            while line := await asyncio.wait_for(process.stdout.readline(), self.timeout + 30):
                request = json.loads(line)
                if request.get("method") == "finished":
                    await process.wait()
                    await stderr
                    result = request["result"]
                    return AgentResult(failure_mode=FailureMode.NONE if result["completed"]
                                       else FailureMode.MAX_STEPS_EXCEEDED if result.get("failure") == "max_steps"
                                       else FailureMode.UNKNOWN)
                try:
                    if request["method"] == "browser" and browser:
                        await rpc("renew", {"leaseId": lease})
                        result = await browser.call(request["args"])
                    elif request["method"] == "observe":
                        if self.driver == "opcode":
                            observation = await rpc("observe", {"target": {"kind": "display"}})
                            result = observation
                        else:
                            image = Image.open(io.BytesIO(await session.screenshot()))
                            png = io.BytesIO()
                            image.save(png, format="PNG")
                            result = {"image": {"base64": base64.b64encode(png.getvalue()).decode(),
                                                "width": image.width, "height": image.height}}
                    elif request["method"] == "input":
                        action = request["args"]["action"]
                        if self.driver == "opcode":
                            if observation is None:
                                raise RuntimeError("Observe before input")
                            current, observation = observation, None
                            if "x" in action and "y" in action:
                                try:
                                    await rpc("presence.update", {"participantId": participant, "cursor": {
                                        "target": {"kind": "display"}, "x": action["x"] / current["image"]["width"],
                                        "y": action["y"] / current["image"]["height"]}})
                                except OpcodeRpcError as error:
                                    if error.code != "overloaded":
                                        raise
                            result = await rpc("input", {"leaseId": lease,
                                "observationId": current["observationId"], "action": action})
                        else:
                            await session.execute_action(cua_action(action))
                            result = {"delivery": "dispatchedUnverified"}
                    else:
                        raise ValueError("Unsupported bridge operation")
                    reply = {"id": request["id"], "result": result}
                except Exception as error:
                    reply = {"id": request["id"], "error": str(error)}
                process.stdin.write((json.dumps(reply) + "\n").encode())
                await process.stdin.drain()
            raise RuntimeError("The Codex bridge ended without an attempt result")
        finally:
            if process and process.returncode is None:
                process.terminate()
                try:
                    await asyncio.wait_for(process.wait(), 10)
                except asyncio.TimeoutError:
                    process.kill()
                    await process.wait()
            cleanup_errors = []
            async def cleanup(operation):
                try:
                    await operation
                except Exception as error:
                    cleanup_errors.append(str(error))
            if browser:
                await cleanup(browser.close())
            if heartbeat_pid:
                await cleanup(self.shell(session, shlex.join(["python3", "-c",
                    "import os,signal,sys;os.kill(int(open(sys.argv[1]).read()),signal.SIGTERM)", heartbeat_pid]), check=False))
            if heartbeat_log:
                async def save_heartbeat():
                    (directory / "heartbeat.log").write_bytes(await session.sandbox.files.read_bytes(heartbeat_log))
                await cleanup(save_heartbeat())
            if lease:
                await cleanup(rpc("release", {"leaseId": lease}))
            if participant:
                await cleanup(rpc("presence.leave", {"participantId": participant}))
            if getattr(self, "broker_pid_file", None):
                await cleanup(self.shell(session, shlex.join(["python3", "-c",
                    "import os,signal,sys;os.kill(int(open(sys.argv[1]).read()),signal.SIGTERM)", self.broker_pid_file]), check=False))
            if cleanup_errors:
                (directory / "cleanup-errors.json").write_text(json.dumps(cleanup_errors, indent=2))


def cua_action(action):
    kind = action["kind"]
    classes = {"click": cb.ClickAction, "doubleClick": cb.DoubleClickAction,
               "rightClick": cb.RightClickAction, "hover": cb.MoveToAction}
    if kind in classes:
        return classes[kind](x=round(action["x"]), y=round(action["y"]))
    if kind == "drag":
        return cb.DragAction(from_x=round(action["x"]), from_y=round(action["y"]),
                             to_x=round(action["toX"]), to_y=round(action["toY"]))
    if kind == "text":
        return cb.TypeAction(text=action["text"])
    if kind == "key":
        keys = [key.lower().replace("control", "ctrl").replace("meta", "cmd") for key in action["key"].split("+")]
        return cb.HotkeyAction(keys=keys) if len(keys) > 1 else cb.KeyAction(key=keys[0])
    if kind == "scroll" and action.get("axis", "y") == "y":
        return cb.ScrollAction(direction="down" if action["amount"] > 0 else "up",
                                amount=abs(action["amount"]) * 40)
    raise ValueError(f"No Cua Bench mapping for {kind}; no input was sent")
