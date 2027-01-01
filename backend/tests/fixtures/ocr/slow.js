// Stub Tesseract (#760 tests), run as `node slow.js <ms> stdin …`: answers
// like words.js, but only after <ms> milliseconds.
setTimeout(() => import('./words.js'), Number(process.argv[2]));
