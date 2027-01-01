// Stub Tesseract (#760 tests), run as `node words.js stdin stdout … tsv`:
// reads the page image from stdin and, if it is a PNG, prints made-up TSV
// words (a heading and a body line); prints only the header otherwise.
const HEADER = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
const word = (left, top, width, height, text) => `5\t1\t1\t1\t1\t1\t${left}\t${top}\t${width}\t${height}\t90\t${text}`;
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const png = Buffer.concat(chunks);
  const isPng = png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const rows = [HEADER];
  if (isPng && process.argv.includes('stdin') && process.argv.includes('tsv')) {
    rows.push(word(100, 100, 100, 60, 'Day'), word(215, 100, 30, 60, '1'), word(260, 100, 300, 60, 'Stubtown'));
    rows.push(word(100, 200, 120, 30, 'Walking'), word(235, 200, 60, 30, 'tour'), word(310, 200, 120, 30, 'included'));
  }
  process.stdout.write(`${rows.join('\n')}\n`);
});
