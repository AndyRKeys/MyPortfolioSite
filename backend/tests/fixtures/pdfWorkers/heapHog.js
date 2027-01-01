// Stub PDF reader child (#760 tests): allocates JS objects without bound
// until the V8 heap cap kills it.
const kept = [];
process.stdin.resume();
process.stdin.on('end', () => {
  for (;;) kept.push(new Array(100000).fill({ n: kept.length }));
});
