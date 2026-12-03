import fs from 'fs';
import os from 'os';
import path from 'path';

// Regression for #28: limits read at module load must see values that only exist in the .env file.
test('limits defined only in .env are applied when the app loads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfg-env-'));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'MAX_PDF_PAGES=11\nSCAN_CONCURRENCY=3\nMAX_ZIP_ENTRIES=7\n');
  process.env.DOTENV_CONFIG_PATH = envFile;

  try {
    jest.isolateModules(() => {
      require('../index.js');
      expect(require('../pdf-invoice.parser.js').MAX_PDF_PAGES).toBe(11);
      expect(require('../gmail.util.js').SCAN_CONCURRENCY).toBe(3);
      expect(require('../scanner.service.js').MAX_ZIP_ENTRIES).toBe(7);
    });
  } finally {
    delete process.env.DOTENV_CONFIG_PATH;
    for (const name of ['MAX_PDF_PAGES', 'SCAN_CONCURRENCY', 'MAX_ZIP_ENTRIES']) delete process.env[name];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
