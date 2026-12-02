import type { DatabaseSync } from 'node:sqlite';
import { atomic } from './match-store.js';

/** AVAILABLE: free. OCCUPIED: a group meetup has it. */
export type ResourceStatus = 'AVAILABLE' | 'OCCUPIED';

/** One meeting room at one time (UTC ISO). */
export interface ResourceSlot {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  capacity: number;
  status: ResourceStatus;
  /** The meetup group that has the room, when occupied. */
  bookingId: string | null;
}

/** A slot as the organisers' file describes it, before anything is booked. */
export type ResourceSeed = Pick<ResourceSlot, 'id' | 'name' | 'startsAt' | 'endsAt' | 'capacity'>;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS resource_slots (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'room',
    name TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    capacity INTEGER NOT NULL,
    position INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'AVAILABLE',
    booking_kind TEXT,
    booking_id TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS resource_slots_free ON resource_slots (kind, status, starts_at);
`;

type Raw = Record<string, string | number | null>;

/**
 * The venue's meeting rooms, one row per room and time, each with a status.
 * This is the one place that says whether a room is free:
 *   SELECT name, starts_at, status FROM resource_slots ORDER BY starts_at, name
 */
export class ResourceStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(SCHEMA);
  }

  /**
   * Brings the table in line with the organisers' file: new slots are added,
   * free ones follow the file, and free ones that left the file are removed.
   * A slot that is booked is never changed or removed.
   */
  sync(seeds: ResourceSeed[], now: string): void {
    atomic(this.db, () => {
      const upsert = this.db.prepare(
        `INSERT INTO resource_slots (id, name, starts_at, ends_at, capacity, position, updated_at)
         VALUES (:id, :name, :startsAt, :endsAt, :capacity, :position, :now)
         ON CONFLICT (id) DO UPDATE SET
           position = excluded.position,
           name = CASE WHEN status = 'AVAILABLE' THEN excluded.name ELSE name END,
           starts_at = CASE WHEN status = 'AVAILABLE' THEN excluded.starts_at ELSE starts_at END,
           ends_at = CASE WHEN status = 'AVAILABLE' THEN excluded.ends_at ELSE ends_at END,
           capacity = CASE WHEN status = 'AVAILABLE' THEN excluded.capacity ELSE capacity END`,
      );
      seeds.forEach((seed, position) => upsert.run({ ...seed, position, now }));
      const kept = new Set(seeds.map((seed) => seed.id));
      const free = this.db.prepare("SELECT id FROM resource_slots WHERE status = 'AVAILABLE'").all() as { id: string }[];
      const remove = this.db.prepare('DELETE FROM resource_slots WHERE id = ?');
      for (const { id } of free) if (!kept.has(id)) remove.run(id);
    });
  }

  /** Free rooms that have not started, earliest first, then in the file's order. */
  available(now: string): ResourceSlot[] {
    const rows = this.db
      .prepare("SELECT * FROM resource_slots WHERE status = 'AVAILABLE' AND starts_at > ? ORDER BY starts_at, position, id")
      .all(now) as Raw[];
    return rows.map(toSlot);
  }

  /** Every slot, earliest first: the venue's whole timetable with what is taken. */
  all(): ResourceSlot[] {
    return (this.db.prepare('SELECT * FROM resource_slots ORDER BY starts_at, position, id').all() as Raw[]).map(toSlot);
  }

  /** Gives a free room to a meetup group. False when it was taken already. */
  occupy(slotId: string, groupId: string, now: string): boolean {
    const { changes } = this.db
      .prepare("UPDATE resource_slots SET status = 'OCCUPIED', booking_kind = 'meetup', booking_id = ?, updated_at = ? WHERE id = ? AND status = 'AVAILABLE'")
      .run(groupId, now, slotId);
    return Number(changes) === 1;
  }
}

function toSlot(row: Raw): ResourceSlot {
  return {
    id: row.id as string,
    name: row.name as string,
    startsAt: row.starts_at as string,
    endsAt: row.ends_at as string,
    capacity: row.capacity as number,
    status: row.status as ResourceStatus,
    bookingId: row.booking_id as string | null,
  };
}
