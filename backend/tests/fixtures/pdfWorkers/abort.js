// Stub PDF reader child (#760 tests): aborts with nothing on stderr, so
// nothing says it ran out of memory.
process.stdin.resume();
process.stdin.on('end', () => process.abort());
