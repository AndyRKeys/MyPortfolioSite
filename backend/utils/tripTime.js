/**
 * Trip times (#731). A booking's time is local wall-clock time plus an IANA
 * zone ("2027-03-12T14:05" in "Europe/Lisbon"), because a flight leaves in one
 * zone and lands in another. These helpers check a zone and format a local time
 * for pushes and lists.
 */

// ── Zones

// An IANA zone the runtime knows. Offsets and abbreviations ("GMT+1", "EST")
// are refused even where Intl accepts them: they ignore summer time.
export function isValidZone(zone) {
  if (typeof zone !== 'string' || zone === '') return false;
  if (zone !== 'UTC' && !zone.includes('/')) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// A valid zone in the runtime's own spelling ('europe/london' → 'Europe/London'),
// so one zone is always stored one way. Call after isValidZone.
export function canonicalZone(zone) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone }).resolvedOptions().timeZone;
}

// ── Formatting

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;

// The zone's offset from UTC, in ms, at the instant utcMs. tripMailExtract.js
// uses it to check a zone an email names against the email's ISO offset.
export function zoneOffsetMs(utcMs, zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs)).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// The instant a local wall-clock time in zone means (in a skipped or repeated
// hour at a clock change, one of the candidates; good enough for a label)
function localToUtcMs(y, mo, d, h, mi, zone) {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let utc = wall - zoneOffsetMs(wall, zone);
  utc = wall - zoneOffsetMs(utc, zone);
  return utc;
}

// '14:05', or '14:05 WET' when zone isn't the zone the owner is in now, so a
// push for a Lisbon flight read in Tokyo says whose clock it means.
// localIso: 'YYYY-MM-DDTHH:MM' (seconds allowed); zone: a valid IANA zone.
export function formatLocal(localIso, zone, { currentZone } = {}) {
  const m = LOCAL_RE.exec(String(localIso));
  if (!m) throw new Error(`[trips] formatLocal: not a local date-time — got ${JSON.stringify(localIso)}`);
  const [, y, mo, d, h, mi] = m;
  const time = `${h}:${mi}`;
  if (zone === currentZone) return time;
  const utc = localToUtcMs(+y, +mo, +d, +h, +mi, zone);
  const abbr = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'short' })
    .formatToParts(new Date(utc)).find(p => p.type === 'timeZoneName')?.value;
  return abbr ? `${time} ${abbr.replace(/\s+/g, '')}` : time;
}
