// Removes one user account without sending any email: deletes the Users doc and the Auth record.
// The app's Reject button does the same deletes but also emails the address, which is wrong for test accounts.
//
//   node scripts/delete-user.mjs <uid> [--repoint-to <uid>] [target flags]     dry run
//   node scripts/delete-user.mjs <uid> ... --apply                                write, with an undo file
//   node scripts/delete-user.mjs --restore <undo.json> [target flags] [--apply]   undo a run
//   Target flags: see scripts/lib/admin.mjs (--env-file, --allow-prod, --gcloud-account, --emulator, --from-snapshot, --backup-dir).
//
// --repoint-to first moves this user's item history to another user: requestor / distributor {id, name, email} and
// donorId on Donations, donorId on BulkDonations, requestor {id, name, email} on Orders, and the user's distributedItems
// onto the kept user (entries whose item no longer exists are left out). Organization snapshots are left alone.
// Without it the script refuses when any record references the user.
//
// The undo recreates the Auth record first (same uid, email, claims; no password, the person uses "Forgot password"),
// then puts back the rewritten fields and the Users doc. If the email now belongs to another login, the undo writes nothing.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import {
    Plan,
    applyPlan,
    connect,
    fail,
    getPath,
    loadCollections,
    loginsWithEmail,
    parseArgs,
    printWrites,
    restoreUndo,
    summarizeWrites
} from './lib/admin.mjs';

const USAGE =
    'usage: node scripts/delete-user.mjs <uid> [--repoint-to <uid>] [--apply] [target flags]\n       node scripts/delete-user.mjs --restore <undo.json> [--apply] [target flags]';
const { flags, positional } = parseArgs({ value: ['--repoint-to'], usage: USAGE });
const uid = positional[0];
const repointTo = flags['repoint-to'] ?? null;
if (!uid && !flags.restore) fail(USAGE);
if (uid && flags.restore) fail('--restore takes an undo file, not a uid');
if (repointTo && repointTo === uid) fail('--repoint-to must be a different user');

const ctx = await connect(flags, { script: 'delete-user' });

if (flags.restore) {
    if (!(await restoreUndo(ctx, flags.restore))) await legacyRestore(flags.restore);
} else {
    await run();
}

async function run() {
    const store = await loadCollections(ctx, ['Users', 'Donations', 'BulkDonations', 'Orders']);
    const plan = new Plan(store);
    const doc = plan.get('Users', uid) ?? null;
    const auth = await ctx.auth.lookup(uid);
    console.log(`\nUsers/${uid}: ${doc ? `${doc.displayName} <${doc.email}> org=${doc.organization?.name ?? 'none'}` : 'MISSING'}`);
    console.log(`Auth ${uid}: ${auth ? `${auth.email} claims=${JSON.stringify(auth.claims)}` : 'MISSING'}`);
    if (!doc && !auth) fail('nothing to delete');
    if (auth?.email) {
        const others = await loginsWithEmail(ctx, auth.email, uid);
        console.log(
            others.length > 0
                ? `   NOTE: ${others.length} other login(s) use ${auth.email}: ${others.map((u) => u.uid).join(', ')}; an undo of this run would be refused while that is so`
                : `   ${auth.email} is used by no other login`
        );
    }

    const REFERENCES = [
        ['Donations', 'requestor', 'person'],
        ['Donations', 'distributor', 'person'],
        ['Donations', 'donorId', 'id'],
        ['BulkDonations', 'donorId', 'id'],
        ['Orders', 'requestor', 'person']
    ];
    const found = [];
    for (const [col, field, kind] of REFERENCES) {
        for (const [id, data] of plan.all(col)) {
            const value = kind === 'id' ? getPath(data, field) : getPath(data, `${field}.id`);
            if (value === uid) found.push({ col, id, field, kind, data });
        }
    }

    if (found.length === 0) {
        console.log('nothing references this user');
    } else if (!repointTo) {
        const counts = {};
        for (const f of found) counts[`${f.col}.${f.field}`] = (counts[`${f.col}.${f.field}`] ?? 0) + 1;
        fail(
            `records still reference this user (${Object.entries(counts)
                .map(([k, n]) => `${k}: ${n}`)
                .join(', ')}); pass --repoint-to <uid> to move them first`
        );
    } else {
        const target = plan.get('Users', repointTo);
        if (!target) fail(`--repoint-to ${repointTo}: no Users doc`);
        if (!target.displayName || !target.email) fail(`--repoint-to ${repointTo}: Users doc has no displayName or email`);
        console.log(`\nmoving history to Users/${repointTo}: ${target.displayName} <${target.email}> org=${target.organization?.name ?? 'none'}`);
        if ((doc?.organization?.id ?? null) !== (target.organization?.id ?? null)) {
            console.log('   NOTE: the two users are on different organizations; organization snapshots on the moved records stay as they are');
        }
        for (const { col, id, field, kind, data } of found) {
            if (kind === 'id') plan.set(col, id, field, repointTo);
            else {
                plan.set(col, id, `${field}.id`, repointTo);
                plan.set(col, id, `${field}.name`, target.displayName);
                plan.set(col, id, `${field}.email`, target.email);
            }
            console.log(`   ${col}/${id}${data.tagNumber ? ` (${data.tagNumber})` : ''}: ${field}`);
        }
        const items = doc?.distributedItems ?? [];
        const live = items.filter((item) => plan.exists('Donations', item.id));
        for (const item of items.filter((i) => !live.includes(i)))
            console.log(`   skip distributed entry ${item.tagNumber ?? ''} ${item.id}: the item record no longer exists`);
        const added = plan.addToArray('Users', repointTo, 'distributedItems', live, (item) => item.id);
        if (added.length > 0) console.log(`   Users/${repointTo}: add ${added.length} distributed item(s)`);
    }
    if (doc) plan.delete('Users', uid);

    const writes = plan.writes();
    console.log(`\nplanned: ${summarizeWrites(writes)}${auth ? '; Auth: 1 login deleted' : ''}`);
    printWrites(writes);

    if (!ctx.apply) {
        console.log('\ndry-run complete; re-run with --apply to write');
        return;
    }
    await applyPlan(ctx, uid, writes, {
        auth: { deleted: auth ? [{ ...auth, uid }] : [] },
        after: async () => {
            if (auth) {
                await ctx.auth.delete(uid);
                console.log('deleted Auth record');
            }
            console.log('done; no email was sent');
        }
    });
}

async function legacyRestore(file) {
    const backup = JSON.parse(readFileSync(resolve(file), 'utf8'));
    if (backup.projectId !== ctx.projectId) fail(`backup is for ${backup.projectId}; this run targets ${ctx.projectId}`);
    if (!Array.isArray(backup.changes)) fail('this backup predates --restore; put the Users doc back by hand from its "users" field');
    const db = ctx.db;
    const decode = (value) => {
        if (Array.isArray(value)) return value.map(decode);
        if (value && typeof value === 'object') {
            if (value._absent === true) return FieldValue.delete();
            if (Array.isArray(value._ts)) return new Timestamp(value._ts[0], value._ts[1]);
            if (typeof value._ref === 'string') return db.doc(value._ref);
            return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
        }
        return value;
    };
    const id = backup.uid;
    console.log(`\nundoing the removal of ${id} (older backup format, no changed-since check)`);
    const batch = db.batch();
    let writes = 0;
    for (const { path, before } of backup.changes) {
        const ref = db.doc(path);
        if (!(await ref.get()).exists) {
            console.log(`   SKIP ${path}: no longer exists`);
            continue;
        }
        console.log(`   ${path}: put back ${Object.keys(before).join(', ')}`);
        batch.update(ref, decode(before));
        writes++;
    }
    if (backup.addedItems?.length > 0 && backup.repointTo) {
        const ref = db.collection('Users').doc(backup.repointTo);
        if ((await ref.get()).exists) {
            console.log(`   Users/${backup.repointTo}: take back ${backup.addedItems.length} distributed item(s)`);
            batch.update(ref, { distributedItems: FieldValue.arrayRemove(...backup.addedItems) });
            writes++;
        }
    }
    const userRef = db.collection('Users').doc(id);
    if (backup.users && !(await userRef.get()).exists) {
        console.log(`   Users/${id}: recreate`);
        batch.set(userRef, decode(backup.users));
        writes++;
    }
    const recreateAuth = backup.auth && !(await ctx.auth.lookup(id));
    if (recreateAuth) {
        const holders = await loginsWithEmail(ctx, backup.auth.email, id);
        if (holders.length > 0) fail(`\nrestore blocked: ${backup.auth.email} now belongs to ${holders.map((u) => u.uid).join(', ')}; nothing was written`);
        console.log(`   Auth ${id}: recreate ${backup.auth.email} (no password)`);
    }
    if (!ctx.apply) {
        console.log('\nrestore dry-run complete; re-run with --apply to write');
        return;
    }
    if (recreateAuth) {
        const claims = typeof backup.auth.claims === 'string' ? JSON.parse(backup.auth.claims) : (backup.auth.claims ?? null);
        await ctx.auth.create({ ...backup.auth, uid: id, claims });
    }
    if (writes > 0) await batch.commit();
    console.log('\nrestored');
}
