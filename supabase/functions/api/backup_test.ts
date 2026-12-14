import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type SweepBuffer,
  sweepLiveSessions,
  sweepOne,
  type SweepStore,
} from "./backup.ts";
import { SESSION_TTL_SECONDS, SessionMeta } from "./buffer.ts";
import type { LiveCheckpoint } from "./checkpoint.ts";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const RECENT = new Date(NOW - 10 * 60 * 1000).toISOString(); // 10 min ago
const STALE = new Date(NOW - (SESSION_TTL_SECONDS + 60) * 1000).toISOString();

function meta(id: string, startAttendanceAt = RECENT): SessionMeta {
  return {
    id,
    preceptorId: "HFN-PREC-001",
    centerId: null,
    latitude: 13.0827,
    longitude: 80.2707,
    startAttendanceAt,
    meditationStartAt: startAttendanceAt,
    meditationEndAt: null,
    status: "meditating",
    shortCode: "AAAA11",
    frozen: false,
    type: "regular",
    matchRadiusMeters: 30,
  };
}

/// In-memory Redis side: live sessions and their attendee sets.
class FakeBuffer implements SweepBuffer {
  metas = new Map<string, SessionMeta>();
  sets = new Map<string, Set<string>>();
  calls: string[] = [];
  live(m: SessionMeta, attendees: string[]) {
    this.metas.set(m.id, m);
    this.sets.set(m.id, new Set(attendees));
  }
  async count(id: string) {
    this.calls.push(`count:${id}`);
    return this.sets.get(id)?.size ?? 0;
  }
  async getMeta(id: string) {
    this.calls.push(`getMeta:${id}`);
    return this.metas.get(id) ?? null;
  }
  async attendees(id: string) {
    this.calls.push(`attendees:${id}`);
    return [...(this.sets.get(id) ?? [])];
  }
  async restoreSession(m: SessionMeta, attendees: string[]) {
    this.calls.push(`restore:${m.id}`);
    this.live(m, attendees);
  }
  async evict(m: SessionMeta) {
    this.calls.push(`evict:${m.id}`);
    this.metas.delete(m.id);
    this.sets.delete(m.id);
  }
}

/// In-memory Postgres side: backups and finalized rows.
class FakeStore implements SweepStore {
  backups = new Map<string, { meta: SessionMeta; attendees: string[] }>();
  finalizedRows = new Map<string, { meta: SessionMeta; attendees: string[] }>();
  finalizedLookupFails = false;
  /// Simulates Stop landing mid-restore: finalized from the Nth lookup on.
  finalizeAfterLookups = Infinity;
  private lookups = 0;
  async list(): Promise<LiveCheckpoint[]> {
    return [...this.backups.values()].map((b) => ({
      id: b.meta.id,
      attendeeCount: b.attendees.length,
      startAttendanceAt: b.meta.startAttendanceAt,
    }));
  }
  async read(id: string) {
    return this.backups.get(id) ?? null;
  }
  async write(m: SessionMeta, attendees: string[]) {
    this.backups.set(m.id, { meta: m, attendees });
    return null;
  }
  async remove(id: string) {
    this.backups.delete(id);
  }
  async isFinalized(id: string) {
    if (this.finalizedLookupFails) return null;
    this.lookups++;
    if (this.lookups >= this.finalizeAfterLookups) return true;
    return this.finalizedRows.has(id);
  }
  async finalize(m: SessionMeta, attendees: string[]) {
    this.finalizedRows.set(m.id, { meta: m, attendees });
    return null;
  }
}

function row(store: FakeStore, id: string): LiveCheckpoint {
  const b = store.backups.get(id)!;
  return {
    id,
    attendeeCount: b.attendees.length,
    startAttendanceAt: b.meta.startAttendanceAt,
  };
}

Deno.test("unchanged count: one SCARD, no write", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  buf.live(meta("s1"), ["A", "B"]);
  store.backups.set("s1", { meta: meta("s1"), attendees: ["A", "B"] });

  assertEquals(await sweepOne(buf, store, row(store, "s1"), NOW), "unchanged");
  assertEquals(buf.calls, ["count:s1"]);
});

Deno.test("empty session with an empty backup is unchanged", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  buf.live(meta("s1"), []);
  store.backups.set("s1", { meta: meta("s1"), attendees: [] });

  assertEquals(await sweepOne(buf, store, row(store, "s1"), NOW), "unchanged");
});

Deno.test("new check-ins: the backup is refreshed", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  buf.live(meta("s1"), ["A", "B", "C"]);
  store.backups.set("s1", { meta: meta("s1"), attendees: ["A"] });

  assertEquals(await sweepOne(buf, store, row(store, "s1"), NOW), "written");
  assertEquals(store.backups.get("s1")!.attendees.sort(), ["A", "B", "C"]);
});

Deno.test("Redis lost the session: restored from the backup, still live", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  store.backups.set("s1", { meta: meta("s1"), attendees: ["A", "B"] });

  assertEquals(await sweepOne(buf, store, row(store, "s1"), NOW), "restored");
  assertEquals(buf.metas.get("s1")!.status, "meditating");
  assertEquals(buf.metas.get("s1")!.frozen, false);
  assertEquals([...buf.sets.get("s1")!].sort(), ["A", "B"]);
  assertEquals(store.finalizedRows.size, 0); // still live, not finalized
  assertEquals(store.backups.has("s1"), true);
});

Deno.test("partial loss: restore keeps check-ins newer than the backup", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  // Meta key gone but the set survived with a newer member.
  buf.sets.set("s1", new Set(["A", "B", "C"]));
  store.backups.set("s1", { meta: meta("s1"), attendees: ["A"] });

  assertEquals(await sweepOne(buf, store, row(store, "s1"), NOW), "restored");
  assertEquals([...buf.sets.get("s1")!].sort(), ["A", "B", "C"]);
});

Deno.test("Stop already flushed it: leftover backup is deleted, not restored", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  store.backups.set("s1", { meta: meta("s1"), attendees: ["A"] });
  store.finalizedRows.set("s1", { meta: meta("s1"), attendees: ["A"] });

  assertEquals(await sweepOne(buf, store, row(store, "s1"), NOW), "cleaned");
  assertEquals(store.backups.has("s1"), false);
  assertEquals(buf.calls.some((c) => c.startsWith("restore")), false);
});

Deno.test("Stop lands mid-restore: the restored session is evicted again", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  store.backups.set("s1", { meta: meta("s1"), attendees: ["A"] });
  store.finalizeAfterLookups = 2; // 1st lookup: not yet; 2nd (post-restore): yes

  assertEquals(await sweepOne(buf, store, row(store, "s1"), NOW), "cleaned");
  assertEquals(buf.metas.has("s1"), false);
  assertEquals(store.backups.has("s1"), false);
});

Deno.test("can't tell if finalized: the backup is left alone", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  store.backups.set("s1", { meta: meta("s1"), attendees: ["A"] });
  store.finalizedLookupFails = true;

  assertEquals(await sweepOne(buf, store, row(store, "s1"), NOW), "skipped");
  assertEquals(store.backups.has("s1"), true);
  assertEquals(buf.metas.has("s1"), false);
});

Deno.test("abandoned session (past the TTL): finalized from the backup", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  store.backups.set("old", { meta: meta("old", STALE), attendees: ["A", "B"] });

  assertEquals(await sweepOne(buf, store, row(store, "old"), NOW), "finalized");
  const flushed = store.finalizedRows.get("old")!;
  assertEquals(flushed.meta.status, "ended");
  assertEquals(flushed.meta.meditationEndAt, new Date(NOW).toISOString());
  assertEquals(flushed.attendees.sort(), ["A", "B"]);
  assertEquals(store.backups.has("old"), false);
});

Deno.test("abandoned session still in Redis: finalized from the live set", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  buf.live(meta("old", STALE), ["A", "B", "C"]);
  store.backups.set("old", { meta: meta("old", STALE), attendees: ["A"] });

  assertEquals(await sweepOne(buf, store, row(store, "old"), NOW), "finalized");
  assertEquals(store.finalizedRows.get("old")!.attendees.sort(), [
    "A",
    "B",
    "C",
  ]);
  assertEquals(buf.metas.has("old"), false); // evicted
});

Deno.test("sweep summarizes every outcome across sessions", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  // unchanged
  buf.live(meta("same"), ["A"]);
  store.backups.set("same", { meta: meta("same"), attendees: ["A"] });
  // grew
  buf.live(meta("grew"), ["A", "B"]);
  store.backups.set("grew", { meta: meta("grew"), attendees: [] });
  // lost
  store.backups.set("lost", { meta: meta("lost"), attendees: ["A"] });
  // abandoned
  store.backups.set("old", { meta: meta("old", STALE), attendees: ["A"] });

  const summary = await sweepLiveSessions(buf, store, NOW);
  assertEquals(summary, {
    checked: 4,
    written: 1,
    restored: 1,
    finalized: 1,
    cleaned: 0,
    errors: 0,
  });
});

Deno.test("one failing session doesn't stop the sweep", async () => {
  const buf = new FakeBuffer();
  const store = new FakeStore();
  buf.live(meta("ok"), ["A", "B"]);
  store.backups.set("ok", { meta: meta("ok"), attendees: ["A"] });
  store.backups.set("bad", { meta: meta("bad"), attendees: ["A"] });
  const realCount = buf.count.bind(buf);
  buf.count = async (id: string) => {
    if (id === "bad") throw new Error("redis down");
    return await realCount(id);
  };

  const summary = await sweepLiveSessions(buf, store, NOW);
  assertEquals(summary!.written, 1);
  assertEquals(summary!.errors, 1);
});
