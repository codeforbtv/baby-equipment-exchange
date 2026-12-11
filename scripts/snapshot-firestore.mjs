// Read-only copy of every top-level Firestore collection and the Auth user list (no password hashes).
//
//   node scripts/snapshot-firestore.mjs --out <dir> [target flags, see scripts/lib/admin.mjs]
//   --collections A,B   only these collections

import { resolve } from 'node:path';
import { connect, fail, parseArgs, splitList, takeSnapshot } from './lib/admin.mjs';

const USAGE = 'usage: node scripts/snapshot-firestore.mjs --out <dir> [--collections A,B] [target flags]';
const { flags } = parseArgs({ value: ['--out', '--collections'], usage: USAGE });
if (!flags.out) fail(USAGE);
if (flags.apply || flags.restore || flags['from-snapshot']) fail('this script only reads; --apply, --restore and --from-snapshot do not apply');

const ctx = await connect(flags, { script: 'snapshot-firestore' });
const out = resolve(flags.out);
const collections = flags.collections ? splitList(flags.collections) : undefined;
const summary = await takeSnapshot(ctx, out, { collections });
console.log(`\nwritten to ${out}`);
console.log(JSON.stringify(summary, null, 1));
