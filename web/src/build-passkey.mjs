// Bundle the browser passkey client (Smart Account Kit + Stellar SDK)
// into one file the dashboard can serve. Run by `npm run build` in web/
// and automatically before `npm start`. Output is gitignored.
//
// The Stellar SDK resolves from the repo-root hoisted install (npm
// workspaces) — esbuild bundles that single copy; no second SDK is
// installed inside web/ (two copies break smart-account auth, Phase 2).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));

await build({
  entryPoints: [path.join(here, 'passkey-client.mjs')],
  outfile: path.join(here, '..', 'public', 'passkey.bundle.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  logLevel: 'info',
});
