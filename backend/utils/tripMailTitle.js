/**
 * A forwarded booking's title, built from its fields (#731, PR #764 round 3),
 * so every email of a kind gets the same kind of title: two booking.com stays
 * read by the model came back one titled with the hotel and one with the room
 * type. utils/tripMailExtract.js uses the model's (or markup's) own title
 * only when the fields don't give one:
 *   flight     "Flight LHR → JFK" (both airport codes trusted), else
 *              "Flight <airline> <flight number>", else "Flight to <end city>"
 *   stay       the start place's name (the hotel), else the provider; the
 *              model's title is never used when it is the room type
 *   car        "Car hire · <provider> · <pick-up city>" (what is known)
 *   transport  "<mode or provider> <start> → <end>" (city, else place name;
 *              "Transport" when there is a route but no mode or provider)
 *   activity   "Activity · <provider> · <name>": the name is the given title
 *              without an "Activity", "Tickets for" or "Booking:" prefix, and
 *              left out when it is the provider (owner decision, round 3)
 *   other      the given title, else the provider
 * The caller falls back to the subject, then "Forwarded booking", as before.
 * No logging here: the caller logs where the title came from, never the title.
 */

const SEP = ' · ';
export const TITLE_MAX = 200;

const text = (v) => (typeof v === 'string' && v.replace(/\0/g, '').trim() ? v.replace(/\0/g, '').trim() : null);
const same = (a, b) => a != null && b != null && a.toLocaleLowerCase('en') === b.toLocaleLowerCase('en');
const clipTitle = (s) => s.slice(0, TITLE_MAX).trim();

// An activity's own name: the given title without a generic prefix, or null
function activityName(title, provider) {
  let name = text(title);
  if (!name) return null;
  name = name.replace(/^(?:activity\b\s*[:\-–·]?|tickets?\s+for\b|booking\s*:)\s*/i, '').trim();
  return name && !same(name, provider) ? name : null;
}

// What the type's fields give, or null
function fromFields(b, { modelTitle, cities, mode }) {
  const provider = text(b.provider);
  const details = b.details && typeof b.details === 'object' ? b.details : {};
  const placeName = (end) => text(b[`${end}_place`]?.name);
  const city = (end) => text(cities?.[end]);
  switch (b.type) {
    case 'flight': {
      const code = (v) => (typeof v === 'string' && /^[A-Za-z]{3}$/.test(v.trim()) ? v.trim() : null);
      const dep = code(details.departure_airport);
      const arr = code(details.arrival_airport);
      if (dep && arr) return `Flight ${dep.toUpperCase()} → ${arr.toUpperCase()}`;
      const named = [text(details.airline), text(details.flight_number)].filter(Boolean);
      if (named.length) return `Flight ${named.join(' ')}`;
      return city('end') ? `Flight to ${city('end')}` : null;
    }
    case 'stay':
      return placeName('start') ?? provider;
    case 'car': {
      const parts = [provider, city('start')].filter(Boolean);
      return parts.length ? ['Car hire', ...parts].join(SEP) : null;
    }
    case 'transport': {
      const from = city('start') ?? placeName('start');
      const to = city('end') ?? placeName('end');
      const route = from && to ? `${from} → ${to}` : to ? `to ${to}` : from ? `from ${from}` : null;
      const how = text(mode) ?? provider ?? (route ? 'Transport' : null);
      const parts = [how, route].filter(Boolean);
      return parts.length ? parts.join(' ') : null;
    }
    case 'activity': {
      const parts = [provider, activityName(modelTitle, provider)].filter(Boolean);
      return parts.length ? ['Activity', ...parts].join(SEP) : null;
    }
    default:
      return null;
  }
}

/**
 * The title for booking b: { title, from } with from 'fields', 'model' (the
 * given title) or 'provider'; { title: null, from: null } when none of them
 * gives one (the caller uses the subject). cities: { start, end } city names
 * when known; mode: a transport's mode label (markup's "Train 9014").
 */
export function titleFromFields(b, { modelTitle = null, cities = {}, mode = null } = {}) {
  const built = text(fromFields(b, { modelTitle, cities, mode }));
  if (built) return { title: clipTitle(built), from: 'fields' };
  // An activity's given title and provider are both in its built title: none means neither was given
  if (b.type === 'activity') return { title: null, from: null };
  const given = text(modelTitle);
  const roomType = b.type === 'stay' ? text(b.details?.room_type) : null;
  if (given && !same(given, roomType)) return { title: clipTitle(given), from: 'model' };
  const provider = text(b.provider);
  if (provider) return { title: clipTitle(provider), from: 'provider' };
  return { title: null, from: null };
}
