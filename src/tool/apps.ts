import { Schema } from 'effect';

/** Optional fields come from app metadata; drivers that cannot read it omit them. */
export const RunningAppSchema = Schema.Struct({
  pid: Schema.Number, name: Schema.String,
  bundleId: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.Literals(['regular', 'accessory'])),
  frontmost: Schema.optional(Schema.Boolean),
  opensWebLinks: Schema.optional(Schema.Boolean),
  defaultBrowser: Schema.optional(Schema.Boolean),
});
export type RunningApp = typeof RunningAppSchema.Type;
export const decodeApps = Schema.decodeUnknownSync(Schema.Array(RunningAppSchema));

const describe = (app: RunningApp) => `PID ${app.pid} ${JSON.stringify(app.name)}` +
  ([app.bundleId, app.kind].some(Boolean) ? ` (${[app.bundleId, app.kind].filter(Boolean).join(', ')})` : '');
const list = (apps: readonly RunningApp[]) => apps.slice(0, 8).map(describe).join('; ') + (apps.length > 8 ? `; and ${apps.length - 8} more` : '');

/** Exactly one running app by PID, name or bundle ID. Never guesses between candidates. */
export function resolveApp(value: unknown, requested: string): RunningApp {
  const apps = decodeApps(value);
  const wanted = requested.trim().toLowerCase();
  const matches = apps.filter(app => String(app.pid) === wanted || app.name.toLowerCase() === wanted || app.bundleId?.toLowerCase() === wanted);
  if (matches.length === 1) return matches[0]!;
  if (matches.length) throw new Error(`${matches.length} running apps match ${JSON.stringify(requested)}. Retry with the PID of the one you mean: ${list(matches)}.`);
  const similar = wanted.length < 3 ? [] : apps.filter(app => app.name.toLowerCase().includes(wanted) || app.bundleId?.toLowerCase().includes(wanted));
  throw new Error(`No running app matches ${JSON.stringify(requested)} exactly.` + (similar.length ? ` Similar: ${list(similar)}.` : ' Use desktop_apps to list running apps.'));
}

/** Menu bar and helper processes are noise unless asked for; they still resolve by name or PID. */
export function listedApps(value: unknown, includeAccessory: boolean): readonly RunningApp[] {
  const apps = decodeApps(value);
  return includeAccessory ? apps : apps.filter(app => app.kind !== 'accessory');
}
