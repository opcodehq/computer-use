import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Authority } from "../src/desktop/authority.js";
import { X11Backend } from "../src/desktop/backend.js";
import { DesktopController } from "../src/desktop/controller.js";
import {
  type Action,
  type Request,
  scopes,
  type Target,
} from "../src/desktop/protocol.js";

class Fixture extends X11Backend {
  override async validate() {
    const frame = await this.capture();
    return { ...frame, focus: 1, displayGeometry: frame.geometry };
  }
  delivered: Action[] = [];
  block = false;
  color = 0;
  width = 640;
  releaseCount = 0;
  failRelease = false;
  override async geometry() {
    return { id: 1, x: 0, y: 0, width: this.width, height: 480 };
  }
  override async capture() {
    return {
      geometry: await this.geometry(),
      png: Buffer.from("png"),
      ppm: Buffer.from("ppm"),
      sample: Buffer.alloc(16, this.color),
    };
  }
  override async state() {
    return { focus: 1, x: 0, y: 0 };
  }
  override async input(_t: Target, a: Action, s: AbortSignal) {
    if (a.kind === "keyUp") {
      if (this.failRelease) throw Error("driver disconnected");
      this.releaseCount++;
      return;
    }
    this.delivered.push(a);
    if (this.block)
      await new Promise<void>((_, reject) => {
        if (s.aborted) return reject(Error("cancelled"));
        s.addEventListener("abort", () => reject(Error("cancelled")), {
          once: true,
        });
      });
  }
}
const request = (
  method: string,
  args: Record<string, unknown> = {},
): Request => ({ id: randomUUID(), generation: "one", method, args });
test("grants are scoped, expiring, revocable and invalid after rebind", () => {
  let now = 10;
  const auth = new Authority("one", () => now);
  const g = auth.issue("viewer", ["viewer-read"], 1000);
  assert.throws(() => auth.verify(g.token, "input-control"), /scope/);
  now = 1011;
  assert.throws(() => auth.verify(g.token), /expired/);
  const newer = auth.issue("a", ["observe"], 1000);
  auth.rebind("two");
  assert.throws(() => auth.verify(newer.token), /invalid/);
});
test("one controller, takeover cancels queued input and releases held keys; fresh observation required", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opcode-controller-")),
    backend = new Fixture("", {}),
    c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const a = c.authority.issue("agent", [...scopes], 60000),
      b = c.authority.issue("human", [...scopes], 60000);
    const lease = (await c.call(request("acquire"), a)) as { id: string };
    await assert.rejects(c.call(request("acquire"), b), /controller/);
    const obs = await c.observe(a, { kind: "display" });
    backend.block = true;
    const action = c.call(
      request("input", {
        leaseId: lease.id,
        observationId: obs.observationId,
        action: { kind: "keyDown", key: "Shift" },
      }),
      a,
    );
    const failure = assert.rejects(action, (error: unknown) => {
      assert.equal((error as { delivery: string }).delivery, "unknown");
      assert.equal((error as { code: string }).code, "outcome_unknown");
      return true;
    });
    // Until the key press is held up in the driver; how long that takes varies.
    while (!backend.delivered.length)
      await new Promise((r) => setTimeout(r, 1));
    const queued = c.call(
      request("input", {
        leaseId: lease.id,
        observationId: obs.observationId,
        action: { kind: "click", x: 10, y: 10 },
      }),
      a,
    );
    const rejected = assert.rejects(queued, /control|Control/);
    const takeover = (await c.call(request("takeover"), b)) as { id: string };
    await Promise.all([failure, rejected]);
    assert.equal(backend.delivered.length, 1);
    assert.equal(backend.releaseCount, 1);
    await assert.rejects(
      c.call(
        request("input", {
          leaseId: takeover.id,
          observationId: obs.observationId,
          action: { kind: "click", x: 10, y: 10 },
        }),
        b,
      ),
      /Observe/,
    );
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("duplicate mutations do not replay; changed pixels, geometry and generation reject input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opcode-controller-")),
    backend = new Fixture("", {}),
    c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const a = c.authority.issue("agent", [...scopes], 60000);
    const lease = (await c.call(request("acquire"), a)) as { id: string };
    const obs = await c.observe(a, { kind: "display" });
    const r = request("input", {
      leaseId: lease.id,
      observationId: obs.observationId,
      action: { kind: "click", x: 10, y: 10 },
    });
    await c.call(r, a);
    await c.call(r, a);
    assert.equal(backend.delivered.length, 1);
    const next = await c.observe(a, { kind: "display" });
    backend.color = 100;
    await assert.rejects(
      c.call(
        request("input", {
          leaseId: lease.id,
          observationId: next.observationId,
          action: { kind: "click", x: 10, y: 10 },
        }),
        a,
      ),
      /changed/,
    );
    await assert.rejects(
      c.call({ ...request("observe"), generation: "old" }, a),
      /rebind/,
    );
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("multiplayer cursors require presence scope and do not grant OS input; participant leave fences held input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opcode-multiplayer-"));
  const backend = new Fixture("", {});
  const c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const viewer = c.authority.issue("viewer", ["viewer-read"], 60000);
    const participant = c.authority.issue(
      "alice",
      ["viewer-read", "presence"],
      60000,
    );
    const controller = c.authority.issue("bob", [...scopes], 60000);
    await assert.rejects(c.call(request("presence.join"), viewer), /scope/);
    const alice = (await c.call(
      request("presence.join", { name: "Alice", role: "human" }),
      participant,
    )) as { id: string };
    await assert.rejects(
      c.call(request("takeover", { participantId: alice.id }), participant),
      /scope/,
    );
    await assert.rejects(
      c.call(request("takeover", { participantId: alice.id }), controller),
      /another credential/,
    );
    const bob = (await c.call(
      request("presence.join", { name: "Bob" }),
      controller,
    )) as { id: string };
    const lease = (await c.call(
      request("takeover", { participantId: bob.id }),
      controller,
    )) as { id: string };
    const observation = await c.observe(controller, { kind: "display" });
    await c.call(
      request("input", {
        leaseId: lease.id,
        observationId: observation.observationId,
        action: { kind: "keyDown", key: "Shift" },
      }),
      controller,
    );
    await c.call(
      request("presence.leave", { participantId: alice.id }),
      participant,
    );
    assert.equal(c.multiplayerState().controller?.participantId, bob.id);
    await c.call(
      request("presence.leave", { participantId: bob.id }),
      controller,
    );
    assert.equal(c.multiplayerState().controller, null);
    assert.equal(backend.releaseCount, 1);
    await assert.rejects(
      c.call(request("renew", { leaseId: lease.id }), controller),
      /Acquire/,
    );
    c.authority.revoke(controller.id);
    await assert.rejects(
      c.call(request("presence.join"), controller),
      /revoked/,
    );
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("revocation and rebind remove multiplayer identities and invalidate participant-bound leases", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opcode-multiplayer-"));
  const c = new DesktopController(new Fixture("", {}), "one", directory);
  await c.init();
  try {
    const host = c.authority.issue("host", [...scopes], 60000);
    const guest = c.authority.issue("guest", [...scopes], 60000);
    const participant = (await c.call(request("presence.join"), guest)) as {
      id: string;
    };
    await c.call(request("takeover", { participantId: participant.id }), guest);
    await c.call(request("revoke", { id: guest.id }), host, true);
    assert.deepEqual(c.multiplayerState(), {
      participants: [],
      controller: null,
    });
    await c.call(request("presence.join"), host);
    await c.call(request("rebind", { generation: "two" }), host, true);
    assert.deepEqual(c.multiplayerState(), {
      participants: [],
      controller: null,
    });
    await assert.rejects(c.call(request("presence.join"), host), /rebind/);
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a busy observer cannot evict another participant's actionable observation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opcode-multiplayer-"));
  const backend = new Fixture("", {});
  const c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const agent = c.authority.issue("agent", [...scopes], 60000);
    const viewer = c.authority.issue("viewer", ["viewer-read"], 60000);
    const lease = (await c.call(request("acquire"), agent)) as { id: string };
    const observation = await c.observe(agent, { kind: "display" });
    for (let i = 0; i < 40; i++) await c.observe(viewer, { kind: "display" });
    await c.call(
      request("input", {
        leaseId: lease.id,
        observationId: observation.observationId,
        action: { kind: "click", x: 1, y: 1 },
      }),
      agent,
    );
    assert.equal(backend.delivered.length, 1);
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("failed key release remains journaled and blocks acquisition until restart cleanup succeeds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opcode-recovery-"));
  const backend = new Fixture("", {});
  const controller = new DesktopController(backend, "one", directory);
  await controller.init();
  try {
    const grant = controller.authority.issue("agent", [...scopes], 60000);
    const lease = (await controller.call(request("acquire"), grant)) as {
      id: string;
    };
    const observation = await controller.observe(grant, { kind: "display" });
    await controller.call(
      request("input", {
        leaseId: lease.id,
        observationId: observation.observationId,
        action: { kind: "keyDown", key: "Shift" },
      }),
      grant,
    );
    backend.failRelease = true;
    await assert.rejects(
      controller.call(request("stop"), grant),
      /could not be released/,
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, "held-input.json"), "utf8"))
        .keys,
      ["Shift"],
    );
    await assert.rejects(
      controller.call(request("takeover"), grant),
      /transition/,
    );
    await controller.close();
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, "held-input.json"), "utf8"))
        .keys,
      ["Shift"],
    );
    const recoveredBackend = new Fixture("", {});
    const recovered = new DesktopController(recoveredBackend, "two", directory);
    try {
      await recovered.init();
      assert.equal(recoveredBackend.releaseCount, 1);
      assert.deepEqual(
        JSON.parse(await readFile(join(directory, "held-input.json"), "utf8"))
          .keys,
        [],
      );
    } finally {
      await recovered.close();
    }
  } finally {
    await controller.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("transient shortcuts and clicks preserve preexisting held input until explicit release or takeover", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opcode-held-input-"));
  const backend = new Fixture("", {});
  const c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const grant = c.authority.issue("agent", [...scopes], 60000);
    const human = c.authority.issue("human", [...scopes], 60000);
    const lease = (await c.call(request("acquire"), grant)) as { id: string };
    const input = async (action: Action) => {
      const observation = await c.observe(grant, { kind: "display" });
      await c.call(
        request("input", {
          leaseId: lease.id,
          observationId: observation.observationId,
          action,
        }),
        grant,
      );
    };
    const held = async () =>
      JSON.parse(await readFile(join(directory, "held-input.json"), "utf8"));
    await input({ kind: "keyDown", key: "Control" });
    await input({ kind: "buttonDown", button: 1 });
    await input({ kind: "key", key: "Control+a" });
    await input({ kind: "text", text: "hello", pasteKey: "Control+v" });
    await input({ kind: "click", x: 1, y: 1 });
    assert.deepEqual(await held(), { keys: ["Control"], buttons: [1] });
    await input({ kind: "keyUp", key: "Control" });
    await input({ kind: "buttonUp", button: 1 });
    assert.deepEqual(await held(), { keys: [], buttons: [] });
    await input({ kind: "keyDown", key: "Control" });
    await input({ kind: "buttonDown", button: 1 });
    await input({ kind: "key", key: "Control+a" });
    await input({ kind: "click", x: 1, y: 1 });
    await c.call(request("takeover"), human);
    assert.equal(backend.releaseCount, 2);
    assert.equal(
      backend.delivered.filter((action) => action.kind === "buttonUp").length,
      2,
    );
    assert.deepEqual(await held(), { keys: [], buttons: [] });
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("bounded text sequence reports steps, consumes observation and does not permit arbitrary actions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cu-sequence-")),
    backend = new Fixture("", {}),
    c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const grant = c.authority.issue("agent", [...scopes], 60000),
      lease = (await c.call(request("acquire"), grant)) as { id: string };
    const obs = await c.observe(grant, { kind: "display" });
    const result = (await c.call(
      request("sequence", {
        leaseId: lease.id,
        observationId: obs.observationId,
        field: "addressBar",
        text: "https://example.test",
        submit: true,
      }),
      grant,
    )) as { steps: unknown[] };
    assert.equal(result.steps.length, 3);
    assert.deepEqual(
      backend.delivered.map((a) => a.kind),
      ["key", "text", "key"],
    );
    await assert.rejects(
      c.call(
        request("input", {
          leaseId: lease.id,
          observationId: obs.observationId,
          action: { kind: "key", key: "Enter" },
        }),
        grant,
      ),
      /Observe/,
    );
    await assert.rejects(
      c.call(
        request("sequence", {
          leaseId: lease.id,
          observationId: "unused",
          field: "click",
          text: "x",
        }),
        grant,
      ),
    );
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("sequence stops on changed focus and exposes partial delivery without replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cu-sequence-")),
    backend = new Fixture("", {}),
    c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const grant = c.authority.issue("agent", [...scopes], 60000),
      lease = (await c.call(request("acquire"), grant)) as { id: string };
    const obs = await c.observe(grant, { kind: "display" });
    let focusReads = 0;
    backend.state = async () => ({
      focus: focusReads++ === 0 ? 1 : 999,
      x: 0,
      y: 0,
    });
    await assert.rejects(
      c.call(
        request("sequence", {
          leaseId: lease.id,
          observationId: obs.observationId,
          field: "addressBar",
          text: "do not paste",
          submit: true,
        }),
        grant,
      ),
      (e: any) => {
        assert.equal(e.delivery, "unknown");
        assert.equal(e.failedStep, 1);
        assert.equal(e.steps.length, 1);
        return true;
      },
    );
    assert.deepEqual(
      backend.delivered.map((a) => a.kind),
      ["key"],
    );
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("sequence accepts focus changes within the same authorized top-level window", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cu-sequence-")),
    backend = new Fixture("", {}),
    c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const grant = c.authority.issue("agent", [...scopes], 60000),
      lease = (await c.call(request("acquire"), grant)) as { id: string };
    const obs = await c.observe(grant, { kind: "display" });
    let reads = 0;
    backend.state = async () => ({
      focus: reads++ === 0 ? 1 : 2,
      focusWindow: 1,
      x: 0,
      y: 0,
    });
    const result = (await c.call(
      request("sequence", {
        leaseId: lease.id,
        observationId: obs.observationId,
        field: "addressBar",
        text: "https://example.test",
        submit: true,
      }),
      grant,
    )) as { steps: unknown[] };
    assert.equal(result.steps.length, 3);
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
});

/** Two windows side by side, a delivered image at half size, and scriptable changes. */
class BatchFixture extends Fixture {
  layout = [
    { id: 7, x: 0, y: 0, width: 300, height: 480 },
    { id: 8, x: 300, y: 0, width: 340, height: 480 },
  ];
  owner = 7;
  changes = 0;
  onInput: (action: Action, index: number) => void = () => {};
  override async windows() {
    return this.layout.map((w) => ({ ...w }));
  }
  override async state() {
    return { focus: 1, focusWindow: this.owner, x: 0, y: 0 };
  }
  override async under(x: number, _y: number) {
    return [x < 300 ? 7 : 8];
  }
  override async quiet() {
    return { count: this.changes, quietMs: 1000 };
  }
  override async capture(_t?: Target, image?: { maxEdge?: number }) {
    const full = await super.capture();
    return image?.maxEdge
      ? { ...full, image: { width: 320, height: 240 } }
      : full;
  }
  override async input(t: Target, a: Action, s: AbortSignal) {
    await super.input(t, a, s);
    this.changes++;
    this.onInput(a, this.delivered.length - 1);
  }
}
async function batchCase(
  run: (
    backend: BatchFixture,
    batch: (
      steps: unknown[],
      extra?: Record<string, unknown>,
    ) => Promise<Record<string, any>>,
    again: () => Promise<unknown>,
    revoke: () => void,
  ) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "cu-batch-")),
    backend = new BatchFixture("", {}),
    c = new DesktopController(backend, "one", directory);
  await c.init();
  try {
    const grant = c.authority.issue("agent", [...scopes], 60000),
      lease = (await c.call(request("acquire"), grant)) as { id: string };
    let last: Request | undefined;
    await run(
      backend,
      async (steps, extra = {}) => {
        const image = { maxEdge: 320 };
        const seen = (await c.call(request("observe", { image }), grant)) as {
          observationId: string;
        };
        last = request("batch", {
          leaseId: lease.id,
          observationId: seen.observationId,
          steps,
          image,
          ...extra,
        });
        return (await c.call(last, grant)) as Record<string, any>;
      },
      () => c.call(last!, grant),
      () => c.authority.revoke(grant.id),
    );
  } finally {
    await c.close();
    await rm(directory, { recursive: true, force: true });
  }
}
const click = (x: number, y: number) => ({ action: { kind: "click", x, y } });
const type = (text: string) => ({ action: { kind: "text", text } });

test("a batch maps points from the smaller image, runs in order and returns the result", async () => {
  await batchCase(async (backend, batch, again) => {
    const result = await batch([click(10, 20), type("Ada"), click(100, 20)]);
    assert.equal(result.status, "completed");
    assert.deepEqual(
      backend.delivered.map((a) => ("x" in a ? [a.x, a.y] : a.kind)),
      [[21, 41], "text", [201, 41]],
    );
    assert.equal(result.observation.image.width, 320);
    assert.equal(result.observation.imageToDesktop.scaleX, 2);
    // The same request again is a receipt: no second delivery, no stale pixels.
    const repeat = (await again()) as Record<string, any>;
    assert.equal(repeat.status, "completed");
    assert.equal(repeat.observation, undefined);
    assert.equal(backend.delivered.length, 3);
  });
});
test("a batch stops before a covered point, keeps control and says where to continue", async () => {
  await batchCase(async (backend, batch) => {
    backend.onInput = (_a, index) => {
      if (index === 0)
        backend.layout.push({ id: 9, x: 150, y: 0, width: 100, height: 100 });
    };
    const result = await batch([click(10, 20), click(100, 20), type("no")]);
    assert.equal(result.status, "stopped");
    assert.equal(result.completed, 1);
    assert.equal(result.stopped.delivery, "notDispatched");
    assert.equal(backend.delivered.length, 1);
    backend.onInput = () => {};
    // Still holds the lease: the next batch works without acquiring again.
    assert.equal((await batch([click(100, 20)])).status, "completed");
  });
});
test("a batch types into a window it clicked, and never into one it did not", async () => {
  await batchCase(async (backend, batch) => {
    backend.onInput = (a) => {
      if (a.kind === "click") backend.owner = a.x >= 300 ? 8 : 7;
    };
    const moved = await batch([click(200, 20), type("fine")]);
    assert.equal(moved.status, "completed");
    backend.onInput = () => {
      backend.owner = 99;
    };
    const stolen = await batch([type("one"), type("two")]);
    assert.equal(stolen.status, "stopped");
    assert.equal(stolen.completed, 1);
  });
});
test("a batch pastes the way the window it just clicked expects", async () => {
  await batchCase(async (backend, batch) => {
    backend.prepareAction = async (a) =>
      a.kind === "text"
        ? { ...a, pasteKey: backend.owner === 8 ? "Shift+Insert" : "Control+v" }
        : a;
    backend.onInput = (a) => {
      if (a.kind === "click") backend.owner = 8;
    };
    await batch([click(200, 20), type("\u03c0")]);
    const typed = backend.delivered.at(-1)!;
    assert.equal("pasteKey" in typed && typed.pasteKey, "Shift+Insert");
  });
});
test("batches refuse held input and points outside the image without sending anything", async () => {
  await batchCase(async (backend, batch) => {
    await assert.rejects(
      batch([{ action: { kind: "keyDown", key: "Shift" } }]),
    );
    await assert.rejects(batch([click(10, 10), click(400, 10)]), {
      code: "invalid_coordinates",
    });
    assert.equal(backend.delivered.length, 0);
  });
});
test("a batch stops when a menu that is not a listed window covers the next point", async () => {
  await batchCase(async (backend, batch) => {
    let menu = false;
    Object.assign(backend, {
      under: async () => (menu ? [7, 70] : [7]),
    });
    backend.onInput = () => (menu = true);
    const result = await batch([click(10, 20), click(20, 30)]);
    assert.equal(result.status, "stopped");
    assert.equal(result.completed, 1);
    assert.equal(backend.delivered.length, 1);
  });
});
test("a batch whose window read fails sends nothing and leaves control working", async () => {
  await batchCase(async (backend, batch) => {
    const windows = backend.windows.bind(backend);
    backend.windows = async () => {
      throw new Error("closing");
    };
    await assert.rejects(batch([click(10, 20), click(20, 30)]), {
      code: "stale_observation",
    });
    assert.equal(backend.delivered.length, 0);
    backend.windows = windows;
    assert.equal((await batch([click(10, 20)])).status, "completed");
  });
});
test("a fractional point at the edge of a smaller image stays inside the target", async () => {
  await batchCase(async (backend, batch) => {
    assert.equal((await batch([click(319.75, 239.9)])).status, "completed");
    const [sent] = backend.delivered as { x: number; y: number }[];
    assert.deepEqual([sent!.x, sent!.y], [639, 479]);
  });
});
test("a batch returns no picture once its access is withdrawn", async () => {
  // While a step is running.
  await batchCase(async (backend, batch, _again, revoke) => {
    let captures = 0;
    backend.onInput = () => {
      revoke();
      const capture = backend.capture.bind(backend);
      backend.capture = (...args) => (captures++, capture(...args));
    };
    const result = await batch([click(10, 20), click(20, 30)]);
    assert.equal(result.observation, undefined);
    assert.match(result.observationError, /withdrawn/);
    assert.equal(captures, 0);
  });
  // While the picture itself is being taken.
  await batchCase(async (backend, batch, _again, revoke) => {
    backend.onInput = () => {
      const capture = backend.capture.bind(backend);
      backend.capture = async (...args) => {
        const frame = await capture(...args);
        revoke();
        return frame;
      };
    };
    const result = await batch([click(10, 20)]);
    assert.equal(result.completed, 1);
    assert.equal(result.observation, undefined);
    assert.match(result.observationError, /withdrawn/);
  });
});
