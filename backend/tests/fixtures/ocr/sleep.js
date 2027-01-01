// Stub Tesseract (#760 tests), run as `node sleep.js <pid file> stdin …`:
// writes its pid to the file, then never answers.
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
process.stdin.resume();
setInterval(() => {}, 1000);
