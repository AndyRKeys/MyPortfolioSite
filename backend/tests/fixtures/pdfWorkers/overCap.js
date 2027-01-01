// Stub PDF reader child (#760 tests): answers with far more text than the
// character cap it was given, as a broken reader might.
process.stdin.resume();
process.stdin.on('end', () => {
  const lines = Array.from({ length: 2000 }, () => ({ text: 'x'.repeat(100), size: 1, heading: false }));
  process.send({ ok: true, pages: [{ number: 1, lines }], pageCount: 1, total: 200000 }, () => process.disconnect());
});
