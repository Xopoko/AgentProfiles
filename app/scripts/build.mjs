import { build } from 'vite';
import { installMacApp } from './install-macos.mjs';

await build();
if (process.platform === 'darwin') installMacApp('/Applications');
