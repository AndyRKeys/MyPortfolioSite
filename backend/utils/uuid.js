export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// PostgreSQL raises an error for a malformed UUID, which would surface as a 500
export function requireUuid(param = 'id') {
  return (req, res, next) => {
    if (!UUID_RE.test(req.params[param])) return res.status(400).json({ error: 'Invalid id' });
    next();
  };
}
