import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

// Builds only the interface. Installing the macOS app is a separate, explicit step: npm run install:mac.
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Resolve the Vite config from the app folder, whatever the caller's working directory is.
export function buildUi() {
  return build({ root });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildUi();
