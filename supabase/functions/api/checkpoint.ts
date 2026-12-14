import { SupabaseClient } from "./deps.ts";
import {
  DEFAULT_REGULAR_RADIUS_METERS,
  SessionMeta,
  type SessionType,
} from "./buffer.ts";

/// Durability backup for an in-flight session, kept in Postgres so it survives a
/// Redis loss. Written once at session start, then refreshed every couple of
/// minutes by the backup sweep (`backup.ts`, driven by pg_cron) whenever the
/// attendee set has grown. If Redis loses the session, the sweep restores it
/// from here; meditation-stop can also finalize straight from it. The row is
/// deleted once the session is flushed. See `..._session_checkpoints.sql` and
/// `..._schedule_session_backup.sql`.

export interface CheckpointRow {
  id: string;
  preceptor_id: string;
  center_id: string | null;
  latitude: number;
  longitude: number;
  start_attendance_at: string;
  meditation_start_at: string | null;
  short_code: string;
  attendee_ids: string[];
  attendee_count: number;
  type: SessionType | null;
  match_radius_meters: number | null;
}

/// Snapshot -> row. Pure, so the mapping is unit-testable without a DB.
export function metaToRow(
  meta: SessionMeta,
  attendees: string[],
): CheckpointRow {
  return {
    id: meta.id,
    preceptor_id: meta.preceptorId,
    center_id: meta.centerId,
    latitude: meta.latitude,
    longitude: meta.longitude,
    start_attendance_at: meta.startAttendanceAt,
    meditation_start_at: meta.meditationStartAt,
    short_code: meta.shortCode,
    attendee_ids: attendees,
    attendee_count: attendees.length,
    type: meta.type,
    match_radius_meters: meta.matchRadiusMeters,
  };
}

/// Row -> snapshot for recovery. Status is `meditating` when a start time is
/// present (always, in the merged Start/Stop flow), else the legacy
/// `collecting`; the stop path overwrites status to `ended` anyway.
export function rowToMeta(row: CheckpointRow): SessionMeta {
  return {
    id: row.id,
    preceptorId: row.preceptor_id,
    centerId: row.center_id,
    latitude: row.latitude,
    longitude: row.longitude,
    startAttendanceAt: row.start_attendance_at,
    meditationStartAt: row.meditation_start_at,
    meditationEndAt: null,
    status: row.meditation_start_at ? "meditating" : "collecting",
    shortCode: row.short_code,
    frozen: true,
    // Legacy checkpoints predate these; fall back to a safe regular default.
    type: row.type ?? "regular",
    matchRadiusMeters: row.match_radius_meters ?? DEFAULT_REGULAR_RADIUS_METERS,
  };
}

/// Upsert the checkpoint (keyed by session id). Best-effort at the call sites:
/// a failure here must not break starting a session or the backup sweep.
export async function writeCheckpoint(
  db: SupabaseClient,
  meta: SessionMeta,
  attendees: string[],
): Promise<string | null> {
  const { error } = await db
    .from("session_checkpoints")
    .upsert({
      ...metaToRow(meta, attendees),
      updated_at: new Date().toISOString(),
    });
  return error ? error.message : null;
}

const META_COLUMNS =
  "id,preceptor_id,center_id,latitude,longitude,start_attendance_at," +
  "meditation_start_at,short_code,attendee_count,type,match_radius_meters";

/// Read a checkpoint for recovery; null if none exists.
export async function readCheckpoint(
  db: SupabaseClient,
  id: string,
): Promise<{ meta: SessionMeta; attendees: string[] } | null> {
  const { data, error } = await db
    .from("session_checkpoints")
    .select(`${META_COLUMNS},attendee_ids`)
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as unknown as CheckpointRow;
  return { meta: rowToMeta(row), attendees: row.attendee_ids ?? [] };
}

/// Remove the checkpoint once the session is flushed (or being cleaned up).
export async function deleteCheckpoint(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  await db.from("session_checkpoints").delete().eq("id", id);
}

/// Read a checkpoint's session details and saved count WITHOUT the attendee
/// array, for `sessions/get` while a lost session awaits restore. Every member
/// watching the session polls that route, so it must never pull a 70k-id array.
export async function readCheckpointSummary(
  db: SupabaseClient,
  id: string,
): Promise<{ meta: SessionMeta; attendeeCount: number } | null> {
  const { data, error } = await db
    .from("session_checkpoints")
    .select(META_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return null;
  const row = { ...(data as unknown as CheckpointRow), attendee_ids: [] };
  return { meta: rowToMeta(row), attendeeCount: row.attendee_count ?? 0 };
}

/// One live session as the backup sweep sees it: enough to decide whether the
/// backup is stale, without loading the attendee array.
export interface LiveCheckpoint {
  id: string;
  attendeeCount: number;
  startAttendanceAt: string;
}

/// The most sessions one sweep looks at (least-recently-saved first). Far above
/// today's concurrency; if live sessions ever approach it, page through instead
/// — rows whose count never changes keep old `updated_at`s and stay at the front.
export const SWEEP_LIMIT = 2000;

/// Every session that has a backup, i.e. every live (unflushed) session.
/// Returns null on a read error.
export async function listCheckpoints(
  db: SupabaseClient,
): Promise<LiveCheckpoint[] | null> {
  const { data, error } = await db
    .from("session_checkpoints")
    .select("id,attendee_count,start_attendance_at")
    .order("updated_at", { ascending: true })
    .limit(SWEEP_LIMIT);
  if (error || !data) return null;
  return (data as {
    id: string;
    attendee_count: number;
    start_attendance_at: string;
  }[])
    .map((r) => ({
      id: r.id,
      attendeeCount: r.attendee_count ?? 0,
      startAttendanceAt: r.start_attendance_at,
    }));
}
