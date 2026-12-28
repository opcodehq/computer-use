import { z } from "zod";
export const VERSION = 1;
export const scopes = [
  "observe",
  "viewer-read",
  "presence",
  "input-control",
  "recording-start",
  "recording-read",
  "recording-delete",
] as const;
export type Scope = (typeof scopes)[number];
export const Target = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("display") }),
  z.object({ kind: z.literal("window"), id: z.number().int().positive() }),
]);
export type Target = z.infer<typeof Target>;
export const Action = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(["click", "doubleClick", "rightClick", "hover"]),
    x: z.number().finite(),
    y: z.number().finite(),
  }),
  z.object({
    kind: z.literal("drag"),
    x: z.number().finite(),
    y: z.number().finite(),
    toX: z.number().finite(),
    toY: z.number().finite(),
  }),
  z.object({
    kind: z.literal("scroll"),
    amount: z.number().int().min(-30).max(30),
    axis: z.enum(["x", "y"]).default("y"),
  }),
  z
    .object({
      kind: z.enum(["key", "keyDown", "keyUp"]),
      key: z
        .string()
        .regex(/^[a-zA-Z0-9_+]+$/)
        .max(100),
    })
    .refine(
      (a) => a.kind === "key" || !a.key.includes("+"),
      "Held keys must be single keys.",
    ),
  z.object({
    kind: z.enum(["buttonDown", "buttonUp"]),
    button: z.number().int().min(1).max(3),
  }),
  z.object({
    kind: z.literal("text"),
    pasteKey: z
      .enum(["Control+v", "Control+Shift+v", "Shift+Insert"])
      .optional(),
    text: z
      .string()
      .min(1)
      .max(8000)
      .refine((s) => !s.includes("\0")),
  }),
  z.object({
    kind: z.literal("launch"),
    appId: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[a-zA-Z0-9_.-]+$/),
  }),
  z.object({ kind: z.literal("focus"), windowId: z.number().int().positive() }),
]);
export type Action = z.infer<typeof Action>;
/** How an observation's image is delivered. Coordinates always refer to that image. */
export const ImageRequest = z.object({
  maxEdge: z.number().int().min(320).max(8192).optional(),
  format: z.enum(["png", "jpeg"]).default("png"),
});
export type ImageRequest = z.infer<typeof ImageRequest>;
/** Batch steps: complete gestures only, so nothing stays held between them. */
export const BatchStep = z.object({
  action: Action.refine(
    (a) =>
      !["keyDown", "keyUp", "buttonDown", "buttonUp", "launch"].includes(
        a.kind,
      ),
    "Batches take complete actions, not held input or launches.",
  ),
  /** Longest wait for the screen to go still after this step. */
  settleMs: z.number().int().min(0).max(5000).optional(),
});
export type BatchStep = z.infer<typeof BatchStep>;
export const Request = z.object({
  id: z.string().min(1).max(128),
  method: z.string().min(1).max(64),
  generation: z.string().min(1).max(128),
  args: z.record(z.string(), z.unknown()).default({}),
});
export type Request = z.infer<typeof Request>;
export function failure(
  code: string,
  message: string,
  delivery = "notDispatched",
) {
  return Object.assign(new Error(message), { code, delivery });
}
export function errorJSON(e: unknown) {
  const error = e as Error & {
    code?: string;
    delivery?: string;
    steps?: { index: number; delivery: string }[];
    failedStep?: number;
    failedStepDelivery?: string;
  };
  return {
    code: error.code ?? "invalid_request",
    message: error.message ?? "Request failed",
    delivery: error.delivery ?? "notDispatched",
    ...(error.steps
      ? {
          steps: error.steps,
          failedStep: error.failedStep,
          failedStepDelivery: error.failedStepDelivery,
        }
      : {}),
  };
}
export interface Observation {
  observationId: string;
  runtimeGeneration: string;
  displayId: string;
  displayEpoch: number;
  target: Target;
  capturedAt: string;
  capturedMonotonicMs: number;
  image: {
    mimeType: "image/png" | "image/jpeg";
    width: number;
    height: number;
    base64: string;
  };
  desktopBounds: { x: number; y: number; width: number; height: number };
  imageToDesktop: {
    scaleX: number;
    scaleY: number;
    offsetX: number;
    offsetY: number;
  };
  warnings: string[];
}

const leaseId = z.string().min(1);
export const Cursor = z.object({
  target: Target.optional(),
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
});
export interface Participant {
  id: string;
  subject: string;
  name: string;
  role: "human" | "agent";
  color: string;
  cursor: z.infer<typeof Cursor> | null;
  expiresAt: number;
}
const participantId = z.string().uuid();
const recordingId = z.object({ id: z.string().uuid() });
/** Tool metadata and runtime argument validation share these definitions. */
export const methodArguments = {
  health: z.object({}),
  apps: z.object({}),
  windows: z.object({}),
  state: z.object({}),
  observe: z.object({
    target: Target.default({ kind: "display" }),
    image: ImageRequest.optional(),
  }),
  "presence.join": z.object({
    name: z.string().trim().min(1).max(64).optional(),
    role: z.enum(["human", "agent"]).default("human"),
  }),
  "presence.update": z.object({
    participantId,
    cursor: Cursor.nullable().optional(),
  }),
  "presence.leave": z.object({ participantId }),
  "presence.list": z.object({}),
  acquire: z.object({
    participantId: participantId.optional(),
    ttlMs: z.number().int().min(1000).max(60000).default(30000),
  }),
  takeover: z.object({
    participantId: participantId.optional(),
    ttlMs: z.number().int().min(1000).max(60000).default(30000),
  }),
  renew: z.object({ leaseId }),
  release: z.object({ leaseId }),
  stop: z.object({}),
  input: z.object({
    leaseId,
    observationId: z.string().min(1),
    action: Action,
  }),
  sequence: z.object({
    leaseId,
    observationId: z.string().min(1),
    field: z.enum(["addressBar", "focused"]),
    text: z
      .string()
      .min(1)
      .max(8000)
      .refine((s) => !s.includes("\0")),
    submit: z.boolean().default(false),
    finalObservation: z.boolean().default(false),
  }),
  batch: z.object({
    leaseId,
    observationId: z.string().min(1),
    steps: z.array(BatchStep).min(1).max(24),
    image: ImageRequest.optional(),
  }),
  resize: z.object({
    leaseId,
    width: z.number().int().min(320).max(4096),
    height: z.number().int().min(240).max(4096),
  }),
  "recording.start": z.object({
    target: Target.default({ kind: "display" }),
    fps: z.number().int().min(1).max(30).default(10),
    maxBytes: z.number().int().min(1000000).max(1073741824).default(100000000),
    maxSeconds: z.number().int().min(1).max(3600).default(300),
  }),
  "recording.pause": recordingId,
  "recording.resume": recordingId,
  "recording.stop": recordingId,
  "recording.delete": recordingId,
  "recording.list": z.object({}),
  "walkthrough.start": z.object({
    title: z.string().trim().min(1).max(160),
    target: Target.default({ kind: "display" }),
    fps: z.number().int().min(2).max(30).default(12),
    maxSeconds: z.number().int().min(1).max(3600).default(600),
    maxBytes: z.number().int().min(1000000).max(1073741824).default(200000000),
    /** Still time kept before the video skips ahead. 0 keeps real time. */
    idleMs: z.number().int().min(0).max(60000).default(800),
    /** Short chapters hold their last picture this long, so a person can follow. */
    minChapterMs: z.number().int().min(0).max(10000).default(1500),
  }),
  "walkthrough.step": z.object({
    /** From walkthrough.start, so a late call cannot land in someone else's video. */
    id: z.string().uuid(),
    title: z.string().trim().min(1).max(160),
  }),
  "walkthrough.check": z.object({
    id: z.string().uuid(),
    /** The chapter being judged, as returned by walkthrough.step. Default: the newest. */
    chapter: z.number().int().min(1).max(200).optional(),
    passed: z.boolean(),
    title: z.string().trim().min(1).max(160).optional(),
    note: z.string().trim().max(400).optional(),
  }),
  "walkthrough.stop": z.object({
    id: z.string().uuid(),
    /** An existing private directory to copy the video, chapters and player into. */
    directory: z.string().min(1).max(1024).optional(),
  }),
};
export function methodSchema(method: string) {
  const schema = methodArguments[method as keyof typeof methodArguments];
  return schema
    ? z.toJSONSchema(schema)
    : { type: "object", additionalProperties: true };
}
