// Fills a Users doc's missing isDisabled and customClaims from its Auth record. Only missing fields are written.
//
//   node scripts/backfill-user-doc.mjs <uid> [--apply] [target flags]
//   node scripts/backfill-user-doc.mjs --restore <undo.json> [--apply] [target flags]

import { ABSENT, Plan, applyPlan, connect, fail, getPath, isAbsent, loadCollections, parseArgs, printWrites, restoreUndo } from './lib/admin.mjs';

const USAGE =
    'usage: node scripts/backfill-user-doc.mjs <uid> [--apply] [target flags]\n       node scripts/backfill-user-doc.mjs --restore <undo.json> [--apply] [target flags]';
const { flags, positional } = parseArgs({ usage: USAGE });
const uid = positional[0];
if (!uid && !flags.restore) fail(USAGE);

const ctx = await connect(flags, { script: 'backfill-user-doc' });

if (flags.restore) {
    if (!(await restoreUndo(ctx, flags.restore))) fail('not an undo file from this tooling');
} else {
    const plan = new Plan(await loadCollections(ctx, ['Users']));
    const doc = plan.get('Users', uid);
    if (!doc) fail(`Users/${uid} does not exist`);
    const auth = await ctx.auth.lookup(uid);
    if (!auth) fail(`no login for ${uid}`);
    console.log(`\nUsers/${uid}: ${doc.displayName} <${doc.email}>`);
    console.log(`Auth: ${auth.email} disabled=${auth.disabled} claims=${JSON.stringify(auth.claims)}`);
    if (isAbsent(getPath(doc, 'isDisabled'))) plan.set('Users', uid, 'isDisabled', !!auth.disabled);
    if (isAbsent(getPath(doc, 'customClaims'))) plan.set('Users', uid, 'customClaims', auth.claims ?? ABSENT);
    const writes = plan.writes();
    if (writes.length === 0) {
        console.log('nothing missing');
    } else {
        printWrites(writes);
        for (const [f, { after }] of Object.entries(writes[0].fields)) if (f !== 'modifiedAt') console.log(`      ${f} = ${JSON.stringify(after)}`);
        if (ctx.apply) await applyPlan(ctx, uid, writes);
        else console.log('\ndry-run complete; re-run with --apply to write');
    }
}
