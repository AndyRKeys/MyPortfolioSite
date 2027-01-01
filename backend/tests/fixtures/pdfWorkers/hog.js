// Stub PDF worker (#760 tests): allocates without bound until the heap cap
// kills it.
import { parentPort } from 'node:worker_threads';

parentPort.once('message', () => {
  const kept = [];
  for (;;) kept.push(new Array(100000).fill({ n: kept.length }));
});
