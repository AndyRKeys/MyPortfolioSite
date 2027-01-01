// Stub PDF reader child (#760 tests): allocates native memory (ArrayBuffers,
// outside the V8 heap) without bound until the OS data limit stops it.
const kept = [];
process.stdin.resume();
process.stdin.on('end', () => {
  for (;;) kept.push(Buffer.alloc(32 * 1024 * 1024, 1));
});
