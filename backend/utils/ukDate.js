const UK_DATE = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});

// The date in the UK as YYYY-MM-DD. The server runs on UTC, an hour behind in summer.
export function ukDate(at = new Date()) {
  const part = Object.fromEntries(UK_DATE.formatToParts(at).map((p) => [p.type, p.value]));
  return `${part.year}-${part.month}-${part.day}`;
}
