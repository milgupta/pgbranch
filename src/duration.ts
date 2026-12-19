import { PgBranchError } from "./errors.ts";

const UNITS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** Parse `90s`, `30m`, `12h`, `7d` or `2w` into milliseconds. */
export function parseDuration(text: string): number {
  const match = /^(\d{1,9})([smhdw])$/.exec(typeof text === "string" ? text.trim() : "");
  if (!match) {
    throw new PgBranchError(
      `invalid duration ${JSON.stringify(text)}: expected a whole number followed by s, m, h, d or w (for example "7d")`,
    );
  }
  const ms = Number(match[1]) * UNITS[match[2]!]!;
  if (ms <= 0) {
    throw new PgBranchError(`invalid duration ${JSON.stringify(text)}: must be greater than zero`);
  }
  return ms;
}

/** Render an age in milliseconds as a short human string: `3d 4h`, `12m`, `45s`. */
export function formatAge(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}
