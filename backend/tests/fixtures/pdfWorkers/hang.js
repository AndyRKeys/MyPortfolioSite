// Stub PDF worker (#760 tests): takes the bytes and never answers.
import { parentPort } from 'node:worker_threads';

parentPort.once('message', () => {
  setInterval(() => {}, 1000);
});
