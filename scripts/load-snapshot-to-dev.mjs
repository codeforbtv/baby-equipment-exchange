// Puts a local copy (from snapshot-firestore.mjs) into the dev project for a rehearsal, and puts dev back afterwards.
// Refuses any project whose id does not end in -dev (or the local emulator); --allow-prod is refused outright.
//
//   node scripts/load-snapshot-to-dev.mjs <copyDir> --auth-uids <uid,...> [--apply] [target flags]
//       Takes a fresh copy of dev into <backup-dir>/<stamp>-<project>-before-load/, replaces dev's Users,
//       Organizations, Donations, Orders and BulkDonations with <copyDir>'s documents, and imports only the listed
//       logins from <copyDir> (uid, email, name, disabled, claims; no passwords). Other collections and dev's own
//       logins stay. Refuses a uid that already exists in dev. A login whose email is already on a dev login is
//       imported as <uid>@rehearsal.invalid (listed in the output and the load record); Users docs keep the real email.
//
//   node scripts/load-snapshot-to-dev.mjs --restore-dev <devCopyDir> --imported-auth-uids <uid,...> [--apply] [target flags]
//       Puts those five collections back exactly as <devCopyDir> has them and deletes the listed logins.
//       Refuses a listed uid that is one of dev's own logins in <devCopyDir>.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { connect, decode, fail, parseArgs, splitList, takeSnapshot } from './lib/admin.mjs';

const COLLECTIONS = ['Users', 'Organizations', 'Donations', 'Orders', 'BulkDonations'];
const USAGE =
    'usage: node scripts/load-snapshot-to-dev.mjs <copyDir> --auth-uids <uid,...> [--apply] [target flags]\n       node scripts/load-snapshot-to-dev.mjs --restore-dev <devCopyDir> --imported-auth-uids <uid,...> [--apply] [target flags]';
const { flags, positional } = parseArgs({ value: ['--auth-uids', '--restore-dev', '--imported-auth-uids'], usage: USAGE });
if (flags['allow-prod']) fail('refusing: this script never runs against prod, --allow-prod is not accepted');
if (flags['from-snapshot'] || flags.restore) fail(USAGE);
const restoring = !!flags['restore-dev'];
if (restoring ? positional.length > 0 || !flags['imported-auth-uids'] : positional.length !== 1 || !flags['auth-uids']) fail(USAGE);

const ctx = await connect(flags, { script: 'load-snapshot-to-dev' });
const safe = (ctx.kind === 'live' && ctx.projectId.endsWith('-dev')) || (ctx.kind === 'emulator' && ctx.projectId.startsWith('demo-'));
if (!safe) fail(`refusing: ${ctx.projectId} is not a -dev project`);

function readCopy(dir) {
    const abs = resolve(dir);
    if (!existsSync(join(abs, '_summary.json'))) fail(`${abs} is not a copy made by snapshot-firestore.mjs`);
    const summary = JSON.parse(readFileSync(join(abs, '_summary.json'), 'utf8'));
    const cols = {};
    for (const name of COLLECTIONS) {
        const file = join(abs, `${name}.json`);
        if (!existsSync(file)) fail(`${abs} has no ${name}.json`);
        cols[name] = JSON.parse(readFileSync(file, 'utf8'));
    }
    const authFile = join(abs, '_auth-users.json');
    const auth = existsSync(authFile) ? JSON.parse(readFileSync(authFile, 'utf8')) : [];
    return { abs, summary, cols, auth };
}

async function replaceCollections(cols) {
    for (const name of COLLECTIONS) {
        const existing = await ctx.db.collection(name).select().get();
        const incoming = Object.entries(cols[name]);
        console.log(`   ${name}: remove ${existing.size}, write ${incoming.length}`);
        if (!ctx.apply) continue;
        for (let i = 0; i < existing.docs.length; i += 400) {
            const batch = ctx.db.batch();
            for (const d of existing.docs.slice(i, i + 400)) batch.delete(d.ref);
            await batch.commit();
        }
        for (let i = 0; i < incoming.length; i += 400) {
            const batch = ctx.db.batch();
            for (const [id, data] of incoming.slice(i, i + 400)) batch.set(ctx.db.collection(name).doc(id), decode(ctx.db, data));
            await batch.commit();
        }
    }
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');

if (restoring) {
    const copy = readCopy(flags['restore-dev']);
    if (copy.summary.projectId !== ctx.projectId) fail(`${copy.abs} is a copy of ${copy.summary.projectId}, not ${ctx.projectId}`);
    const uids = splitList(flags['imported-auth-uids']);
    const own = new Set(copy.auth.map((u) => u.localId));
    const clash = uids.filter((u) => own.has(u));
    if (clash.length) fail(`refusing: ${clash.join(', ')} are dev's own logins in ${copy.abs}`);
    console.log(`\nput dev back from ${copy.abs} (taken ${copy.summary.takenAt}):`);
    await replaceCollections(copy.cols);
    const present = [];
    for (const uid of uids) {
        const record = await ctx.auth.lookup(uid);
        if (record) present.push(record);
        console.log(`   login ${uid}: ${record ? `delete ${record.email}` : 'already gone'}`);
    }
    if (!ctx.apply) {
        console.log('\ndry-run complete; re-run with --apply to write');
        process.exit(0);
    }
    for (const r of present) await ctx.auth.delete(r.uid);
    console.log('\ndev restored');
} else {
    const copy = readCopy(positional[0]);
    const uids = splitList(flags['auth-uids']);
    const byUid = new Map(copy.auth.map((u) => [u.localId, u]));
    const missing = uids.filter((u) => !byUid.has(u));
    if (missing.length) fail(`not in ${copy.abs}/_auth-users.json: ${missing.join(', ')}`);
    const records = uids.map((uid) => {
        const u = byUid.get(uid);
        return {
            uid,
            email: u.email ?? null,
            displayName: u.displayName ?? null,
            disabled: !!u.disabled,
            emailVerified: !!u.emailVerified,
            claims: u.customAttributes ? JSON.parse(u.customAttributes) : null
        };
    });
    const existing = [];
    for (const r of records) if (await ctx.auth.lookup(r.uid)) existing.push(r.uid);
    if (existing.length) fail(`refusing: these logins already exist in ${ctx.projectId}: ${existing.join(', ')}`);
    const devEmails = new Map((await ctx.auth.list()).filter((u) => u.email).map((u) => [u.email.toLowerCase(), u.uid]));
    const substituted = [];
    for (const r of records) {
        const holder = r.email ? devEmails.get(r.email.toLowerCase()) : undefined;
        if (!holder) continue;
        const replacement = `${r.uid.toLowerCase()}@rehearsal.invalid`;
        substituted.push({ uid: r.uid, originalEmail: r.email, importedEmail: replacement, devLoginWithEmail: holder });
        r.email = replacement;
    }

    console.log(`\nload ${copy.abs} (${copy.summary.projectId}, taken ${copy.summary.takenAt}) into ${ctx.projectId}:`);
    for (const s of substituted)
        console.log(`   login ${s.uid}: ${s.originalEmail} is already dev login ${s.devLoginWithEmail}'s email; importing as ${s.importedEmail}`);
    if (ctx.apply) {
        const before = join(ctx.backupDir, `${stamp}-${ctx.projectId}-before-load`);
        mkdirSync(before, { recursive: true });
        await takeSnapshot(ctx, before);
        console.log(`   fresh copy of ${ctx.projectId} written to ${before}`);
        ctx.devCopy = before;
    }
    await replaceCollections(copy.cols);
    for (const r of records) console.log(`   login ${r.uid}: import ${r.email} claims=${JSON.stringify(r.claims)}`);
    if (!ctx.apply) {
        console.log('\ndry-run complete; re-run with --apply to write (a fresh copy of dev is taken first)');
        process.exit(0);
    }
    await ctx.auth.import(records);
    const record = join(ctx.backupDir, `${stamp}-load-snapshot-to-dev-${ctx.projectId}.json`);
    writeFileSync(
        record,
        JSON.stringify(
            { loadedFrom: copy.abs, devCopy: ctx.devCopy, importedAuthUids: uids, substitutedEmails: substituted, at: new Date().toISOString() },
            null,
            1
        )
    );
    console.log(`\nloaded; record in ${record}`);
    console.log(
        `put dev back with: node scripts/load-snapshot-to-dev.mjs --restore-dev ${ctx.devCopy} --imported-auth-uids ${uids.join(',')} ${ctx.targetFlags} --apply`.replace(
            / +/g,
            ' '
        )
    );
}
