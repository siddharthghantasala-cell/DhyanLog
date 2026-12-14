import { SupabaseClient } from "./deps.ts";
import { SessionMeta } from "./buffer.ts";

/// The single flush: write ONE finalized `meditation_sessions` row for a
/// session. Shared by the preceptor's meditation-stop and the backup sweep's
/// abandoned-session finalizer, so there is exactly one code path that writes
/// the record (and the one-row-per-session invariant lives in one place).
/// Returns an error message, or null on success.
export async function insertFinalizedSession(
  db: SupabaseClient,
  finalized: SessionMeta,
  attendees: string[],
): Promise<string | null> {
  const { error } = await db.from("meditation_sessions").insert({
    id: finalized.id,
    preceptor_id: finalized.preceptorId,
    center_id: finalized.centerId,
    latitude: finalized.latitude,
    longitude: finalized.longitude,
    start_attendance_at: finalized.startAttendanceAt,
    meditation_start_at: finalized.meditationStartAt,
    meditation_end_at: finalized.meditationEndAt,
    status: finalized.status,
    attendee_ids: attendees,
    attendee_count: attendees.length,
    short_code: finalized.shortCode,
    type: finalized.type ?? null,
    match_radius_meters: finalized.matchRadiusMeters ?? null,
  });
  return error ? error.message : null;
}

/// True if the session already has its finalized row (e.g. Stop ran between
/// the backup sweep's reads). Selects only the id, never the attendee array.
/// Returns null when it can't tell (read error): callers then leave the
/// session alone for this tick rather than delete a backup or resurrect a
/// session on a guess.
export async function isFinalized(
  db: SupabaseClient,
  id: string,
): Promise<boolean | null> {
  const { data, error } = await db
    .from("meditation_sessions")
    .select("id")
    .eq("id", id)
    .maybeSingle();
  if (error) return null;
  return data !== null;
}
