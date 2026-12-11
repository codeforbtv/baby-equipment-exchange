// Moves one person to another organization, as a correction (no "original organization" stamp).
//
//   node scripts/move-user-organization.mjs <uid> --to <orgId> [--apply] [target flags]
//   node scripts/move-user-organization.mjs --restore <undo.json> [--apply] [target flags]
//
// Writes: Users.organization and a note line; distributor.organization on Donations they distributed under the old
// name; request snapshots on Donations and Orders that point at the old organization; their distributedItems entries
// move from the old organization's list to the new one's. Absent and null request snapshots are left as they are.

import { Plan, applyPlan, connect, fail, loadCollections, parseArgs, printWrites, restoreUndo, summarizeWrites, todayLabel } from './lib/admin.mjs';

const USAGE =
    'usage: node scripts/move-user-organization.mjs <uid> --to <orgId> [--apply] [target flags]\n       node scripts/move-user-organization.mjs --restore <undo.json> [--apply] [target flags]';
const { flags, positional } = parseArgs({ value: ['--to'], usage: USAGE });
const uid = positional[0];
if (flags.restore ? uid : !uid || !flags.to) fail(USAGE);

const ctx = await connect(flags, { script: 'move-user-organization' });

if (flags.restore) {
    if (!(await restoreUndo(ctx, flags.restore))) fail('not an undo file from this tooling');
} else {
    await run();
}

async function run() {
    const plan = new Plan(await loadCollections(ctx, ['Users', 'Organizations', 'Donations', 'Orders']));
    const user = plan.get('Users', uid);
    if (!user) fail(`Users/${uid} does not exist`);
    const target = plan.get('Organizations', flags.to);
    if (!target) fail(`Organizations/${flags.to} does not exist`);
    const oldId = user.organization?.id ?? null;
    const old = oldId ? plan.get('Organizations', oldId) : null;
    const oldName = old?.name ?? user.organization?.name ?? null;
    console.log(`\nUsers/${uid}: ${user.displayName} <${user.email}>`);
    console.log(`   from ${oldId ?? 'none'} "${oldName ?? ''}"${oldId && !old ? ' (record missing)' : ''}`);
    console.log(`   to   ${flags.to} "${target.name}"`);
    if (oldId === flags.to) fail('already on that organization');

    plan.set('Users', uid, 'organization', { id: flags.to, name: target.name });
    plan.addToArray('Users', uid, 'notes', [`Organization changed from "${oldName ?? 'none'}" to "${target.name}" on ${todayLabel()}.`]);

    let distributor = 0;
    let requests = 0;
    for (const [id, d] of plan.all('Donations')) {
        if (oldName && d.distributor?.id === uid && d.distributor?.organization === oldName) {
            plan.set('Donations', id, 'distributor.organization', target.name);
            distributor++;
        }
    }
    for (const col of ['Donations', 'Orders']) {
        for (const [id, d] of plan.all(col)) {
            if (oldId && d.requestor?.id === uid && d.requestor?.organization?.id === oldId) {
                plan.set(col, id, 'requestor.organization', { id: flags.to, name: target.name });
                requests++;
            }
        }
    }
    let moved = [];
    const items = user.distributedItems ?? [];
    if (old && items.length > 0) {
        const ids = new Set(items.map((i) => i.id));
        moved = plan.removeFromArray('Organizations', oldId, 'distributedItems', (i) => ids.has(i?.id));
        plan.addToArray('Organizations', flags.to, 'distributedItems', moved, (i) => i.id);
    }
    console.log(`   distributor organization renamed on ${distributor} item(s); request snapshots re-pointed: ${requests}`);
    console.log(`   distributed list: ${moved.length} of their ${items.length} entries move from "${oldName}" to "${target.name}"`);
    if (old) console.log(`   "${oldName}" list ${(old.distributedItems ?? []).length} -> ${(plan.get('Organizations', oldId).distributedItems ?? []).length}`);
    console.log(`   "${target.name}" list ${(target.distributedItems ?? []).length} -> ${(plan.get('Organizations', flags.to).distributedItems ?? []).length}`);

    const writes = plan.writes();
    console.log(`\nplanned: ${summarizeWrites(writes)}`);
    printWrites(writes);
    if (!ctx.apply) {
        console.log('\ndry-run complete; re-run with --apply to write');
        return;
    }
    await applyPlan(ctx, uid, writes);
}
