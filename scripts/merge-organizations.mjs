#!/usr/bin/env node
// Renames, merges and deletes Organizations records from a config file, carrying people and history along.
//
//   node scripts/merge-organizations.mjs --config <file> [--only renames|merges|deletes] [--apply] [target flags]
//   node scripts/merge-organizations.mjs --restore <undo.json> [--apply] [target flags]
//
// Config: { renames: [{id, from, to}], merges: [{spare, spareName, keep, keepName, program}], deletes: [{id, name}] }.
// from / spareName / name must equal the live name; keepName must equal the keep record's name after the renames.
// "program" is carried for later program work and not written anywhere. Without --only all three run, in that order.
//
// Rename R to N: the record's name, Users.organization.name on its people, requestor.organization.name on Donations
// and Orders whose snapshot id is R, and Donations.distributor.organization equal to the old name.
//
// Merge spare S into keep K, in this order so a re-run after an interruption finishes the job:
//   1. people on S move to K, with a note line saying where they came from
//   2. Donations and Orders whose request snapshot is S point at K; requestor.originalOrganization keeps S
//   3. Donations and Orders with no request snapshot whose requestor moved get requestor.originalOrganization only
//   4. Donations whose distributor organization is S's name get K's name; distributor.originalOrganization keeps S's
//   5. K takes S's address, phoneNumber, emailFooter, county, createdAt where it has none, and S's distributedItems
//   6. S is deleted
//
// Delete D: only when nobody, no request or order snapshot, no distributor name and no distributed entry points at it.
//
// The undo is field-level: anything changed since the run is skipped and listed unless --force.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Timestamp } from 'firebase-admin/firestore';
import { Plan, applyPlan, connect, fail, loadCollections, parseArgs, printWrites, restoreUndo, summarizeWrites, todayLabel } from './lib/admin.mjs';

const USAGE =
    'usage: node scripts/merge-organizations.mjs --config <file> [--only renames|merges|deletes] [--apply] [target flags]\n       node scripts/merge-organizations.mjs --restore <undo.json> [--apply] [target flags]';
const FILL_FIELDS = ['address', 'phoneNumber', 'emailFooter', 'county', 'createdAt'];
const KINDS = ['renames', 'merges', 'deletes'];

const { flags } = parseArgs({ value: ['--config', '--only'], bool: ['--verbose'], usage: USAGE });
if (!flags.restore && !flags.config) fail(USAGE);
if (flags.only && !KINDS.includes(flags.only)) fail(`--only must be one of ${KINDS.join(', ')}`);

const ctx = await connect(flags, { script: 'merge-organizations' });

if (flags.restore) {
    if (!(await restoreUndo(ctx, flags.restore))) await legacyRestore(flags.restore);
} else {
    await run();
}

async function run() {
    const config = JSON.parse(readFileSync(resolve(flags.config), 'utf8'));
    const kinds = flags.only ? [flags.only] : KINDS;
    const plan = new Plan(await loadCollections(ctx, ['Organizations', 'Users', 'Donations', 'Orders']));
    const startCount = [...plan.all('Organizations')].length;
    const date = todayLabel();
    const blocked = [];
    const tally = {};
    const count = (key, n = 1) => (tally[key] = (tally[key] ?? 0) + n);
    const verbose = (line) => flags.verbose && console.log(line);
    const requestDocs = () => ['Donations', 'Orders'].flatMap((col) => [...plan.all(col)].map(([id, d]) => [col, id, d]));

    if (kinds.includes('renames')) {
        console.log(`\n== renames (${(config.renames ?? []).length})`);
        for (const { id, from, to } of config.renames ?? []) {
            const org = plan.get('Organizations', id);
            if (!org) {
                blocked.push(`rename ${id}: record missing`);
                continue;
            }
            if (org.name === to) {
                console.log(`   ${id}: already "${to}"`);
                count('renames already done');
                continue;
            }
            if (org.name !== from) {
                blocked.push(`rename ${id}: live name "${org.name}" is not "${from}"`);
                continue;
            }
            plan.set('Organizations', id, 'name', to);
            let users = 0;
            let snaps = { Donations: 0, Orders: 0 };
            let distributor = 0;
            for (const [uid, u] of plan.all('Users')) {
                if (u.organization?.id === id) {
                    plan.set('Users', uid, 'organization.name', to);
                    users++;
                }
            }
            for (const [col, docId, d] of requestDocs()) {
                if (d.requestor?.organization?.id === id) {
                    plan.set(col, docId, 'requestor.organization.name', to);
                    snaps[col]++;
                }
            }
            for (const [docId, d] of plan.all('Donations')) {
                if (d.distributor?.organization === from) {
                    plan.set('Donations', docId, 'distributor.organization', to);
                    distributor++;
                }
            }
            console.log(
                `   ${id}: "${from}" -> "${to}"  people ${users}, request snapshots ${snaps.Donations} donations + ${snaps.Orders} orders, distributor name ${distributor}`
            );
            count('organizations renamed');
            count('rename: people', users);
            count('rename: donation request snapshots', snaps.Donations);
            count('rename: order request snapshots', snaps.Orders);
            count('rename: distributor names', distributor);
        }
    }

    if (kinds.includes('merges')) {
        console.log(`\n== merges (${(config.merges ?? []).length})`);
        for (const { spare, spareName, keep, keepName } of config.merges ?? []) {
            const S = plan.get('Organizations', spare);
            const K = plan.get('Organizations', keep);
            if (!K) {
                blocked.push(`merge ${spare} -> ${keep}: keep record missing`);
                continue;
            }
            if (K.name !== keepName) {
                blocked.push(`merge ${spare} -> ${keep}: keep is named "${K.name}", config says "${keepName}"${flags.only ? ' (run the renames first?)' : ''}`);
                continue;
            }
            if (!S) {
                console.log(`   "${spareName}" -> "${keepName}": spare ${spare} is gone, already merged`);
                count('merges already done');
                continue;
            }
            if (S.name !== spareName) {
                blocked.push(`merge ${spare}: live name "${S.name}" is not "${spareName}"`);
                continue;
            }
            const notePrefix = `Organization changed from "${S.name}" to "${K.name}"`;
            const note = `${notePrefix} on ${date} (organization list cleanup).`;
            const original = { id: spare, name: S.name };

            const moved = new Set();
            let newlyMoved = 0;
            for (const [uid, u] of plan.all('Users')) {
                if (u.organization?.id === spare) {
                    plan.set('Users', uid, 'organization', { id: keep, name: K.name });
                    plan.addToArray('Users', uid, 'notes', [note]);
                    moved.add(uid);
                    newlyMoved++;
                    verbose(`      person ${u.displayName} <${u.email}>`);
                } else if (u.organization?.id === keep && (u.notes ?? []).some((n) => typeof n === 'string' && n.startsWith(notePrefix))) {
                    moved.add(uid);
                }
            }
            const repointed = { Donations: 0, Orders: 0 };
            const stamped = { Donations: 0, Orders: 0 };
            for (const [col, id, d] of requestDocs()) {
                const r = d.requestor;
                if (!r || typeof r !== 'object') continue;
                if (r.organization?.id === spare) {
                    plan.set(col, id, 'requestor.organization', { id: keep, name: K.name });
                    if (!('originalOrganization' in r)) plan.set(col, id, 'requestor.originalOrganization', original);
                    repointed[col]++;
                } else if (!('organization' in r) && moved.has(r.id) && !('originalOrganization' in r)) {
                    plan.set(col, id, 'requestor.originalOrganization', original);
                    stamped[col]++;
                }
            }
            let distributor = 0;
            for (const [id, d] of plan.all('Donations')) {
                if (d.distributor && d.distributor.organization === S.name) {
                    plan.set('Donations', id, 'distributor.organization', K.name);
                    if (!('originalOrganization' in d.distributor)) plan.set('Donations', id, 'distributor.originalOrganization', S.name);
                    distributor++;
                }
            }
            const fills = FILL_FIELDS.filter((f) => K[f] === undefined && S[f] !== undefined);
            for (const f of fills) plan.set('Organizations', keep, f, S[f]);
            const items = plan.addToArray('Organizations', keep, 'distributedItems', S.distributedItems ?? [], (i) => i?.id);
            plan.delete('Organizations', spare);

            console.log(
                `   "${S.name}" -> "${K.name}"  people ${newlyMoved}, requests re-pointed ${repointed.Donations} donations + ${repointed.Orders} orders, stamp only ${stamped.Donations} + ${stamped.Orders}, distributor name ${distributor}, distributed entries ${items.length}${fills.length ? `, fills ${fills.join(' ')}` : ''}`
            );
            count('organizations merged away');
            count('merge: people moved', newlyMoved);
            count('merge: donation requests re-pointed', repointed.Donations);
            count('merge: order requests re-pointed', repointed.Orders);
            count('merge: donation requests stamped only', stamped.Donations);
            count('merge: order requests stamped only', stamped.Orders);
            count('merge: distributor names', distributor);
            count('merge: distributed entries added to keep', items.length);
        }
    }

    if (kinds.includes('deletes')) {
        console.log(`\n== deletes (${(config.deletes ?? []).length})`);
        for (const { id, name } of config.deletes ?? []) {
            const D = plan.get('Organizations', id);
            if (!D) {
                console.log(`   ${id} "${name}": already gone`);
                count('deletes already done');
                continue;
            }
            if (D.name !== name) {
                blocked.push(`delete ${id}: live name "${D.name}" is not "${name}"`);
                continue;
            }
            const people = [...plan.all('Users')].filter(([, u]) => u.organization?.id === id).length;
            const snaps = requestDocs().filter(([, , d]) => d.requestor?.organization?.id === id).length;
            const distributor = [...plan.all('Donations')].filter(([, d]) => d.distributor?.organization === D.name).length;
            const items = (D.distributedItems ?? []).length;
            if (people + snaps + distributor + items > 0) {
                blocked.push(
                    `delete ${id} "${D.name}": still used (people ${people}, request snapshots ${snaps}, distributor names ${distributor}, distributed entries ${items})`
                );
                continue;
            }
            plan.delete('Organizations', id);
            console.log(`   ${id} "${D.name}": delete`);
            count('organizations deleted');
        }
    }

    const byName = {};
    for (const [id, o] of plan.all('Organizations')) (byName[o.name] ??= []).push(id);
    for (const [name, ids] of Object.entries(byName)) if (ids.length > 1) blocked.push(`two records would be named "${name}": ${ids.join(', ')}`);

    const writes = plan.writes();
    const endCount = [...plan.all('Organizations')].length;
    console.log('\nsummary:');
    for (const [k, v] of Object.entries(tally)) console.log(`   ${k}: ${v}`);
    console.log(`   organizations: ${startCount} -> ${endCount}`);
    console.log(`\nplanned: ${summarizeWrites(writes)} (${writes.length} writes)`);
    if (flags.verbose) printWrites(writes);
    if (blocked.length) {
        console.log(`\nBLOCKED (${blocked.length}); nothing written:`);
        for (const b of blocked) console.log(`   ${b}`);
        process.exit(1);
    }
    if (!ctx.apply) {
        console.log('\ndry-run complete; re-run with --apply to write (--verbose lists every write)');
        return;
    }
    if (writes.length === 0) {
        console.log('\nnothing to apply');
        return;
    }
    await applyPlan(ctx, flags.only ?? 'all', writes);
}

async function legacyRestore(file) {
    const backup = JSON.parse(readFileSync(resolve(file), 'utf8'));
    if (backup.project !== ctx.projectId) fail(`backup is for ${backup.project}; this run targets ${ctx.projectId}`);
    const entries = Object.entries(backup.before ?? {});
    if (entries.length === 0) fail('backup has no documents');
    const revive = (value) => {
        if (Array.isArray(value)) return value.map(revive);
        if (value && typeof value === 'object') {
            const keys = Object.keys(value);
            if (keys.length === 2 && typeof value._seconds === 'number' && typeof value._nanoseconds === 'number')
                return new Timestamp(value._seconds, value._nanoseconds);
            return Object.fromEntries(keys.map((k) => [k, revive(value[k])]));
        }
        return value;
    };
    console.log(`older backup format: ${entries.length} document(s) from ${file} (taken ${backup.ranAt}) are written back whole`);
    for (const [path] of entries) console.log(`   set ${path}`);
    if (!ctx.apply) {
        console.log('\nrestore dry-run complete; re-run with --apply to write');
        return;
    }
    const batch = ctx.db.batch();
    for (const [path, data] of entries) batch.set(ctx.db.doc(path), revive(data));
    await batch.commit();
    console.log('\nrestored');
}
