import { readdirSync } from 'fs';
import path from 'path';

export const shippedLocales = readdirSync(path.join(process.cwd(), 'locales'), {
  withFileTypes: true,
})
  .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
  .map((entry) => path.basename(entry.name, '.json'))
  .sort();
