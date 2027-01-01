// Stub PDF reader child (#760 tests): dies the way node sometimes does when a
// native allocation fails under the data limit with the machine busy: only the
// C++ runtime's line on stderr (no V8 out-of-memory line), then SIGABRT.
process.stdin.resume();
process.stdin.on('end', () => {
  process.stderr.write("terminate called after throwing an instance of 'std::bad_alloc'\n  what():  std::bad_alloc\n", () => process.abort());
});
