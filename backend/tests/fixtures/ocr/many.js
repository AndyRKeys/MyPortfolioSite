// Stub Tesseract (#760 tests): reads the image, then prints far more made-up
// words than the character cap allows (about 150,000 characters on one page).
const HEADER = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
process.stdin.resume();
process.stdin.on('end', () => {
  const rows = [HEADER];
  for (let line = 0; line < 1500; line++) {
    for (let w = 0; w < 10; w++) rows.push(`5\t1\t1\t1\t${line}\t${w}\t${10 + w * 90}\t${10 + line * 40}\t80\t30\t90\tfillword${w}`);
  }
  process.stdout.write(`${rows.join('\n')}\n`);
});
