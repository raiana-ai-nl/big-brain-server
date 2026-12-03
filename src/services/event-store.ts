import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { atomic } from './match-store.js';

/** One event people attend with the app, as the organisers' file describes it. */
export interface EventRecord {
  id: string;
  name: string;
  city: string;
  venue: string;
  /** ISO time with offset, as written in the file. */
  startsAt: string;
  /** Which picture the app shows on the event's card. */
  cover: string;
  /** How many people the organisers expect. */
  people: number;
  /** The event that is on now: new matches belong to it. At most one. */
  current: boolean;
}

export type EventSeed = Omit<EventRecord, 'current'>;
export interface EventsFile {
  currentId: string | null;
  events: EventSeed[];
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    venue TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    cover TEXT NOT NULL,
    people INTEGER NOT NULL DEFAULT 0,
    is_current INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

type Raw = Record<string, string | number | null>;

/** Reads the events file. Undefined when there is none (matches then carry no event); throws when it is invalid. */
export function loadEventsFile(filePath: string): EventsFile | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const fail = (problem: string): never => {
    throw new Error(`Invalid events file ${filePath}: ${problem}`);
  };
  let raw: { current?: unknown; events?: unknown };
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as typeof raw;
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'not JSON');
  }
  if (!Array.isArray(raw.events)) return fail('"events" must be a list');
  const ids = new Set<string>();
  const events = (raw.events as Record<string, unknown>[]).map((event, i): EventSeed => {
    const where = `events[${i}]`;
    const text = (key: string): string => {
      const value = event[key];
      return typeof value === 'string' && value.trim() ? value : fail(`${where}: "${key}" must be a text`);
    };
    const id = text('id');
    if (ids.has(id)) return fail(`${where}: "id" must be unique`);
    ids.add(id);
    const startsAt = text('startsAt');
    if (Number.isNaN(Date.parse(startsAt))) return fail(`${where}: "startsAt" must be a time like 2026-12-04T09:00:00+01:00`);
    const { people = 0 } = event;
    if (typeof people !== 'number' || !Number.isInteger(people) || people < 0) return fail(`${where}: "people" must be a whole number`);
    return { id, name: text('name'), city: text('city'), venue: text('venue'), startsAt, cover: text('cover'), people };
  });
  const currentId = raw.current ?? null;
  if (currentId !== null && (typeof currentId !== 'string' || !ids.has(currentId))) return fail('"current" must be the id of one of the events');
  return { currentId, events };
}

/**
 * The events, in the same SQLite file as the matches:
 *   SELECT id, name, city, starts_at, is_current FROM events ORDER BY position
 */
export class EventStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(SCHEMA);
  }

  /** Brings the table in line with the organisers' file: its events, in its order, with its current one. */
  sync(file: EventsFile, now: string): void {
    atomic(this.db, () => {
      const upsert = this.db.prepare(
        `INSERT INTO events (id, name, city, venue, starts_at, cover, people, is_current, position, updated_at)
         VALUES (:id, :name, :city, :venue, :startsAt, :cover, :people, :current, :position, :now)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name, city = excluded.city, venue = excluded.venue, starts_at = excluded.starts_at,
           cover = excluded.cover, people = excluded.people, is_current = excluded.is_current, position = excluded.position, updated_at = excluded.updated_at`,
      );
      file.events.forEach((event, position) => upsert.run({ ...event, current: event.id === file.currentId ? 1 : 0, position, now }));
      // An event that left the file is removed; matches made at it keep its id.
      const kept = new Set(file.events.map((event) => event.id));
      const remove = this.db.prepare('DELETE FROM events WHERE id = ?');
      for (const { id } of this.db.prepare('SELECT id FROM events').all() as { id: string }[]) if (!kept.has(id)) remove.run(id);
    });
  }

  all(): EventRecord[] {
    return (this.db.prepare('SELECT * FROM events ORDER BY position, id').all() as Raw[]).map(toEvent);
  }

  current(): EventRecord | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE is_current = 1 ORDER BY position LIMIT 1').get() as Raw | undefined;
    return row && toEvent(row);
  }

  get(id: string): EventRecord | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Raw | undefined;
    return row && toEvent(row);
  }
}

function toEvent(row: Raw): EventRecord {
  return {
    id: row.id as string,
    name: row.name as string,
    city: row.city as string,
    venue: row.venue as string,
    startsAt: row.starts_at as string,
    cover: row.cover as string,
    people: row.people as number,
    current: row.is_current === 1,
  };
}
