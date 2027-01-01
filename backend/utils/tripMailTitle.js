/**
 * A forwarded booking's title, built from its fields (#731, PR #764 round 3),
 * so every email of a kind gets the same kind of title: two booking.com stays
 * read by the model came back one titled with the hotel and one with the room
 * type. utils/tripMailExtract.js uses the model's (or markup's) own title
 * only when the fields don't give one:
 *   flight     "Flight LHR → JFK" (both airport codes trusted), else
 *              "Flight <airline> <flight number>", else "Flight to <end city>"
 *   stay       the start place's name (the hotel), else the model's title,
 *              else the provider; never the room type, a booking site or
 *              the subject (review I-2)
 *   car        "Car hire · <provider> · <pick-up city>" (what is known)
 *   transport  "<mode or provider> <start> → <end>" (city, else place name;
 *              "Transport" when there is a route but no mode or provider)
 *   activity   "Activity · <provider> · <name>": the name is the given title
 *              without an "Activity", "Tickets for", "Booking:" or
 *              "<provider>:" prefix, and left out when it is the provider
 *              (owner decision, round 3)
 * A booking site (OTA_PROVIDERS: booking.com, Expedia, Viator, Rentalcars…)
 * is never a title or a part of one.
 *   other      the given title, else the provider
 * The caller falls back to the subject, then "Forwarded booking", as before.
 * No logging here: the caller logs where the title came from, never the title.
 */

const SEP = ' · ';
export const TITLE_MAX = 200;

const text = (v) => (typeof v === 'string' && v.replace(/\0/g, '').trim() ? v.replace(/\0/g, '').trim() : null);
const same = (a, b) => a != null && b != null && a.toLocaleLowerCase('en') === b.toLocaleLowerCase('en');
const clipTitle = (s) => s.slice(0, TITLE_MAX).trim();

// ── Booking sites
//
// A booking site (an online travel agent) is never a title, nor a part of one:
// a booking.com stay is titled with its hotel, a Viator tour with the tour.
// Matched on a normalised name: lower case, no leading www., no trailing
// .com / .co.uk / .de etc., no spaces or hyphens.
const OTA_PROVIDERS = new Set([
  // booking sites
  'booking.com', 'expedia', 'hotels.com', 'agoda', 'airbnb', 'trip.com', 'ctrip', 'lastminute', 'opodo', 'edreams', 'kayak',
  'priceline', 'trivago', 'hostelworld', 'vrbo', 'hotelbeds', 'ebookers', 'travelocity', 'orbitz', 'momondo', 'skyscanner',
  // car sites
  'rentalcars', 'discovercars',
  // activity sites
  'getyourguide', 'viator', 'klook', 'tiqets',
].map(siteKey));

function siteKey(name) {
  return name.toLowerCase().trim().replace(/^www\./, '').replace(/\.(?:com|net|org|co|[a-z]{2})(?:\.[a-z]{2})?$/, '').replace(/[\s-]+/g, '');
}

/** Whether a name is a booking site (OTA_PROVIDERS), so never a title. */
export function isBookingSite(name) {
  return typeof name === 'string' && name.trim() !== '' && OTA_PROVIDERS.has(siteKey(name));
}

const notSite = (v) => (isBookingSite(v) ? null : v);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// An activity's own name: the given title without a generic prefix ("Activity",
// "Tickets for", "Booking:"), a leading "<provider>:" or "<booking site> ·", or
// a whole "Activity · <provider> ·" from an earlier title; null when nothing
// is left or it is just the provider
function activityName(title, provider) {
  let name = text(title);
  if (!name) return null;
  name = name.replace(/^(?:activity\b\s*[:\-–·|]?|tickets?\s+for\b|booking\s*:)\s*/i, '').trim();
  const head = /^(.+?)\s*[:\-–·|]\s*(.+)$/.exec(name);
  if (head && (same(head[1].trim(), provider) || isBookingSite(head[1]))) name = head[2].trim();
  else if (provider) name = name.replace(new RegExp(`^${escapeRe(provider)}\\s*[:\\-–·|]\\s*`, 'i'), '').trim();
  return name && !same(name, provider) && !isBookingSite(name) ? name : null;
}

// What the type's fields give, or null
function fromFields(b, { modelTitle, cities, mode }) {
  const rawProvider = text(b.provider);
  const provider = notSite(rawProvider);   // a booking site is never a part of a title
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
    case 'stay': {
      // the hotel: its place name, unless that is a booking site or the room type
      const name = notSite(placeName('start'));
      return name && !same(name, text(details.room_type)) ? name : null;
    }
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
      const parts = [provider, activityName(modelTitle, rawProvider)].filter(Boolean);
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
export function titleFromFields(b, { modelTitle = null, cities = {}, mode = null, subject = null } = {}) {
  const built = text(fromFields(b, { modelTitle, cities, mode }));
  if (built) return { title: clipTitle(built), from: 'fields' };
  // An activity's given title and provider are both in its built title: none means neither was usable
  if (b.type === 'activity') return { title: null, from: null };
  // The given title, unless it is the room type, a booking site or just the subject
  const given = text(modelTitle);
  const roomType = b.type === 'stay' ? text(b.details?.room_type) : null;
  if (given && !same(given, roomType) && !isBookingSite(given) && !same(given, text(subject))) {
    return { title: clipTitle(given), from: 'model' };
  }
  const provider = notSite(text(b.provider));
  if (provider) return { title: clipTitle(provider), from: 'provider' };
  return { title: null, from: null };
}

const legCode = (v) => (typeof v === 'string' && /^[A-Za-z]{3}$/.test(v.trim()) ? v.trim().toUpperCase() : null);

/**
 * A flight booking's title listing every leg (#768, owner): "Flight LHR →
 * AUH / AUH → BKK", legs in the order given (time order), each by its
 * airport codes ({ dep, arr }), else its city names ({ from, to }). null for
 * fewer than two legs, or when a leg has neither (the usual title stays).
 * Cut at TITLE_MAX on a leg boundary, ending " / …".
 */
export function flightLegsTitle(legs) {
  if (!Array.isArray(legs) || legs.length < 2) return null;
  const labels = [];
  for (const leg of legs) {
    const [dep, arr] = [legCode(leg?.dep), legCode(leg?.arr)];
    if (dep && arr) labels.push(`${dep} → ${arr}`);
    else if (text(leg?.from) && text(leg?.to)) labels.push(`${text(leg.from)} → ${text(leg.to)}`);
    else return null;
  }
  const full = `Flight ${labels.join(' / ')}`;
  if (full.length <= TITLE_MAX) return full;
  let out = null;
  for (const label of labels) {
    const next = out ? `${out} / ${label}` : `Flight ${label}`;
    if (`${next} / …`.length > TITLE_MAX) break;
    out = next;
  }
  return out ? `${out} / …` : null;
}
