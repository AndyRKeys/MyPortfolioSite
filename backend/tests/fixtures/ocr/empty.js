// Stub Tesseract (#760 tests): reads the image, finds no words.
process.stdin.resume();
process.stdin.on('end', () => process.stdout.write('level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n'));
