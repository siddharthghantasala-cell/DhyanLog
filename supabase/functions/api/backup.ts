import { SESSION_TTL_SECONDS, SessionMeta } from "./buffer.ts";
import {
  deleteCheckpoint,
  listCheckpoints,
  type LiveCheckpoint,
  readCheckpoint,
  writeCheckpoint,
} from "./checkpoint.ts";
import { SupabaseClient } from "./deps.ts";
import { insertFinalizedSession, isFinalized } from "./flush.ts";

/// The periodic backup sweep (pg_cron -> `internal/checkpoint`, every ~2 min).
///
/// A live session exists only in Redis until the preceptor presses Stop. This
/// sweep keeps a copy of each live session's attendee set in Postgres
/// (`session_checkpoints`) so a Redis loss costs at most one interval of
/// check-ins instead of the whole session. Per session it:
///   * backs up   — the set grew since the last copy -> upsert the copy;
///   * restores   — Redis lost the session -> put it back from the copy, so
///                  check-ins keep working and Stop flushes as normal;
///   * finalizes  — the session outlived the buffer TTL (preceptor never
///                  pressed Stop) -> write its one finalized row, like Stop;
///   * cleans up  — Stop already flushed it -> drop the leftover copy.
///
/// Cost stays bounded: the checkpoints table doubles as the live-session index
/// (no extra Redis keys), an unchanged session costs one SCARD, and a write is
/// one row per changed session per tick — never per attendee.

/// The slice of `Buffer` the sweep needs (structural, so tests can fake it).
export interface SweepBuffer {
  count(id: string): Promise<number>;
  getMeta(id: string): Promise<SessionMeta | null>;
  attendees(id: string): Promise<string[]>;
  restoreSession(meta: SessionMeta, attendees: string[]): Promise<void>;
  evict(meta: SessionMeta): Promise<void>;
}

/// The Postgres side of the sweep (checkpoints + the finalized-session table).
export interface SweepStore {
  list(): Promise<LiveCheckpoint[] | null>;
  read(id: string): Promise<{ meta: SessionMeta; attendees: string[] } | null>;
  write(meta: SessionMeta, attendees: string[]): Promise<string | null>;
  remove(id: string): Promise<void>;
  isFinalized(id: string): Promise<boolean | null>;
  finalize(meta: SessionMeta, attendees: string[]): Promise<string | null>;
}

export function postgresSweepStore(db: SupabaseClient): SweepStore {
  return {
    list: () => listCheckpoints(db),
    read: (id) => readCheckpoint(db, id),
    write: (meta, attendees) => writeCheckpoint(db, meta, attendees),
    remove: (id) => deleteCheckpoint(db, id),
    isFinalized: (id) => isFinalized(db, id),
    finalize: (meta, attendees) => insertFinalizedSession(db, meta, attendees),
  };
}

export type SweepOutcome =
  | "unchanged"
  | "written"
  | "restored"
  | "finalized"
  | "cleaned"
  | "skipped"
  | "error";

export interface SweepSummary {
  checked: number;
  written: number;
  restored: number;
  finalized: number;
  cleaned: number;
  errors: number;
}

/// Sessions handled at once. Keeps a tick quick without a burst of hundreds of
/// parallel Redis/Postgres calls.
const CONCURRENCY = 10;

export async function sweepLiveSessions(
  buffer: SweepBuffer,
  store: SweepStore,
  nowMs: number = Date.now(),
): Promise<SweepSummary | null> {
  const live = await store.list();
  if (!live) return null;
  const summary: SweepSummary = {
    checked: live.length,
    written: 0,
    restored: 0,
    finalized: 0,
    cleaned: 0,
    errors: 0,
  };
  for (let i = 0; i < live.length; i += CONCURRENCY) {
    const outcomes = await Promise.all(
      live.slice(i, i + CONCURRENCY).map((row) =>
        sweepOne(buffer, store, row, nowMs).catch((e) => {
          logSweep("sweep_session_failed", row.id, (e as Error).message);
          return "error" as const;
        })
      ),
    );
    for (const o of outcomes) {
      if (o === "written") summary.written++;
      else if (o === "restored") summary.restored++;
      else if (o === "finalized") summary.finalized++;
      else if (o === "cleaned") summary.cleaned++;
      else if (o === "error") summary.errors++;
    }
  }
  return summary;
}

/// Decide and act for one live session. Exported for tests.
export async function sweepOne(
  buffer: SweepBuffer,
  store: SweepStore,
  row: LiveCheckpoint,
  nowMs: number,
): Promise<SweepOutcome> {
  const ageMs = nowMs - Date.parse(row.startAttendanceAt);
  if (ageMs > SESSION_TTL_SECONDS * 1000) {
    return await finalizeAbandoned(buffer, store, row, nowMs);
  }

  // The attendee set only grows (SADD, never SREM), so an unchanged count
  // means an unchanged set: one O(1) SCARD and done — the common case.
  const count = await buffer.count(row.id);
  if (count > 0 && count === row.attendeeCount) return "unchanged";

  const meta = await buffer.getMeta(row.id);
  if (meta) {
    if (count === row.attendeeCount) return "unchanged"; // both zero
    const attendees = await buffer.attendees(row.id);
    const err = await store.write(meta, attendees);
    if (err) {
      logSweep("checkpoint_write_failed", row.id, err);
      return "error";
    }
    return "written";
  }

  // Redis has no record of this session. Either Stop just flushed it (and is
  // about to delete this backup), or Redis lost it.
  const finalized = await store.isFinalized(row.id);
  if (finalized === null) return "skipped"; // can't tell; try next tick
  if (finalized) {
    await store.remove(row.id);
    return "cleaned";
  }
  const saved = await store.read(row.id);
  if (!saved) return "skipped";
  // A partial loss may have left newer check-ins in the set: keep both.
  const live = count > 0 ? await buffer.attendees(row.id) : [];
  const restored: SessionMeta = {
    ...saved.meta,
    status: "meditating",
    frozen: false,
  };
  await buffer.restoreSession(restored, union(saved.attendees, live));
  // If Stop finalized the session while we were restoring, don't leave a
  // zombie in Redis that members could keep checking into.
  if (await store.isFinalized(row.id)) {
    await buffer.evict(restored);
    await store.remove(row.id);
    return "cleaned";
  }
  logSweep("session_restored", row.id);
  return "restored";
}

/// The session outlived the buffer TTL: the preceptor never pressed Stop.
/// Write its one finalized row (from Redis if it's still there, else from the
/// backup) so those check-ins become a record instead of expiring silently.
async function finalizeAbandoned(
  buffer: SweepBuffer,
  store: SweepStore,
  row: LiveCheckpoint,
  nowMs: number,
): Promise<SweepOutcome> {
  const finalized = await store.isFinalized(row.id);
  if (finalized === null) return "skipped";
  if (finalized) {
    await store.remove(row.id);
    return "cleaned";
  }

  let source = await buffer.getMeta(row.id);
  let attendees: string[];
  if (source) {
    attendees = await buffer.attendees(row.id);
  } else {
    const saved = await store.read(row.id);
    if (!saved) return "skipped";
    source = saved.meta;
    const live = (await buffer.count(row.id)) > 0
      ? await buffer.attendees(row.id)
      : [];
    attendees = union(saved.attendees, live);
  }

  const err = await store.finalize(
    {
      ...source,
      status: "ended",
      meditationEndAt: new Date(nowMs).toISOString(),
    },
    attendees,
  );
  if (err) {
    logSweep("abandoned_finalize_failed", row.id, err);
    return "error";
  }
  await buffer.evict(source);
  await store.remove(row.id);
  logSweep("abandoned_session_finalized", row.id);
  return "finalized";
}

function union(a: string[], b: string[]): string[] {
  if (b.length === 0) return a;
  return [...new Set([...a, ...b])];
}

function logSweep(msg: string, sessionId: string, error?: string): void {
  const record: Record<string, unknown> = {
    level: error ? "error" : "info",
    msg,
    session_id: sessionId,
  };
  if (error) record.error = error;
  const line = JSON.stringify(record);
  if (error) console.error(line);
  else console.log(line);
}
