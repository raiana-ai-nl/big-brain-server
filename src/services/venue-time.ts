/** A wall-clock time in a timezone ("2026-12-05T10:00", "Europe/Amsterdam") as a UTC ISO string. */
export function zonedToUtc(local: string, timeZone: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!match) throw new Error(`"${local}" is not a local time like 2026-12-05T10:00`);
  const [year, month, day, hour, minute, second] = match.slice(1).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
  const wanted = Date.UTC(year, month - 1, day, hour, minute, second);
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  // What the zone's clock shows at a UTC instant, read back as if it were UTC.
  const shown = (instant: number) => {
    const parts = Object.fromEntries(format.formatToParts(new Date(instant)).map((p) => [p.type, Number(p.value)]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  };
  // Two rounds settle the offset, also across a daylight-saving change.
  let instant = wanted;
  for (let i = 0; i < 2; i++) instant = wanted - (shown(instant) - instant);
  return new Date(instant).toISOString();
}
