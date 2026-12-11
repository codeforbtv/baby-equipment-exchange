// Offline checks on a copy made by snapshot-firestore.mjs. Exits 1 on any violation.
//
//   node scripts/check-snapshot.mjs <dir>
//   --diff <otherDir>                  list documents added, removed and changed since <otherDir> (the earlier copy);
//                                      findings already present in <otherDir> are reported but do not fail
//   --expect-gone-users <uid,...>      no Auth record, Users doc or reference left for these uids
//   --expect-gone-donations <id,...>   no Donations doc or reference left for these ids
//   --expect-counts Col=n,...          collection sizes, e.g. Organizations=88,Donations=853
//   --expect-list-length Col/id.field=n,...   length of a list field, e.g. Organizations/TiEZ6kkJRHEyHRVLsUc8.distributedItems=38
//   --expect-config <config.json>      with --diff: organization names must equal <otherDir>'s names after the
//                                      config's renames, merges and deletes
//   --collections A,B                  limit --diff to these collections
//   --quiet-diff                       print diff counts only
//   --verbose                          list every reference to a missing record

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fail, getPath, isAbsent, parseArgs, refPath, same, splitList } from './lib/admin.mjs';

const USAGE =
    'usage: node scripts/check-snapshot.mjs <dir> [--diff <otherDir>] [--expect-gone-users ...] [--expect-gone-donations ...] [--expect-counts ...] [--expect-list-length ...] [--expect-config <file>] [--collections A,B] [--quiet-diff]';
const { flags, positional } = parseArgs({
    value: ['--diff', '--expect-gone-users', '--expect-gone-donations', '--expect-counts', '--expect-list-length', '--expect-config', '--collections'],
    bool: ['--quiet-diff', '--verbose'],
    usage: USAGE
});
if (positional.length !== 1) fail(USAGE);

function readCopy(dir) {
    const abs = resolve(dir);
    if (!existsSync(join(abs, '_summary.json'))) fail(`${abs} is not a snapshot directory`);
    const summary = JSON.parse(readFileSync(join(abs, '_summary.json'), 'utf8'));
    const cols = {};
    for (const name of Object.keys(summary.collections)) {
        const file = join(abs, `${name}.json`);
        cols[name] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    }
    const authFile = join(abs, '_auth-users.json');
    const auth = existsSync(authFile)
        ? JSON.parse(readFileSync(authFile, 'utf8')).map((u) => ({
              uid: u.localId,
              email: u.email ?? null,
              displayName: u.displayName ?? null,
              disabled: !!u.disabled,
              claims: u.customAttributes ? JSON.parse(u.customAttributes) : null
          }))
        : [];
    return { dir: abs, summary, cols, auth };
}

const copy = readCopy(positional[0]);
const earlier = flags.diff ? readCopy(flags.diff) : null;
const col = (c, name) => c.cols[name] ?? {};

function findings(c) {
    const out = [];
    const orgs = col(c, 'Organizations');
    const users = col(c, 'Users');
    const donations = col(c, 'Donations');
    const orders = col(c, 'Orders');
    const bulk = col(c, 'BulkDonations');
    const orgNames = new Set(Object.values(orgs).map((o) => o.name));
    const authUids = new Set(c.auth.map((u) => u.uid));
    const add = (kind, key, text) => out.push({ kind, key: `${kind}|${key}`, text });

    const byName = {};
    for (const [id, o] of Object.entries(orgs)) (byName[o.name] ??= []).push(id);
    for (const [name, ids] of Object.entries(byName)) if (ids.length > 1) add('duplicate-org-name', name, `organization name "${name}" on ${ids.join(', ')}`);

    for (const [uid, u] of Object.entries(users)) {
        const org = u.organization;
        if (!org || isAbsent(org) || !org.id) continue;
        if (!orgs[org.id]) add('user-org-missing', uid, `Users/${uid} (${u.email}) organization ${org.id} "${org.name}" does not exist`);
        else if (orgs[org.id].name !== org.name)
            add('user-org-name', uid, `Users/${uid} (${u.email}) organization name "${org.name}" != live "${orgs[org.id].name}"`);
    }
    for (const [name, docs] of [
        ['Donations', donations],
        ['Orders', orders]
    ]) {
        for (const [id, d] of Object.entries(docs)) {
            const org = d.requestor?.organization;
            if (!org || isAbsent(org) || !org.id) continue;
            if (!orgs[org.id])
                add('request-org-missing', `${name}/${id}`, `${name}/${id} request snapshot points at missing organization ${org.id} "${org.name}"`);
            else if (orgs[org.id].name !== org.name)
                add('request-org-name', `${name}/${id}`, `${name}/${id} request snapshot name "${org.name}" != live "${orgs[org.id].name}"`);
        }
    }
    for (const [id, d] of Object.entries(donations)) {
        const name = d.distributor?.organization;
        if (typeof name === 'string' && name && !orgNames.has(name))
            add('distributor-org-name', id, `Donations/${id} (${d.tagNumber}) distributor organization "${name}" is not a live organization name`);
    }

    const donationExists = (path) => path?.startsWith('Donations/') && donations[path.slice('Donations/'.length)] !== undefined;
    for (const [id, o] of Object.entries(orders)) {
        for (const field of ['items', 'rejectedItems']) {
            for (const r of o[field] ?? [])
                if (!donationExists(refPath(r)))
                    add('dangling-donation-ref', `Orders/${id}.${field}.${refPath(r)}`, `Orders/${id}.${field} -> ${refPath(r)} missing`);
        }
        for (const key of Object.keys(o.rejections ?? {}))
            if (!donations[key]) add('dangling-donation-ref', `Orders/${id}.rejections.${key}`, `Orders/${id}.rejections.${key} missing`);
    }
    for (const [id, b] of Object.entries(bulk)) {
        for (const r of b.donations ?? [])
            if (!donationExists(refPath(r)))
                add('dangling-donation-ref', `BulkDonations/${id}.${refPath(r)}`, `BulkDonations/${id}.donations -> ${refPath(r)} missing`);
    }
    for (const [name, docs] of [
        ['Users', users],
        ['Organizations', orgs]
    ]) {
        for (const [id, d] of Object.entries(docs)) {
            for (const item of d.distributedItems ?? []) {
                if (!donations[item.id])
                    add(
                        'dangling-donation-ref',
                        `${name}/${id}.distributedItems.${item.id}`,
                        `${name}/${id}.distributedItems ${item.tagNumber ?? ''} ${item.id} missing`
                    );
            }
        }
    }
    for (const [id, d] of Object.entries(donations)) {
        if (d.bulkCollection && !bulk[d.bulkCollection])
            add('dangling-batch-ref', id, `Donations/${id} (${d.tagNumber}) bulkCollection ${d.bulkCollection} missing`);
    }

    const personKnown = (uid) => users[uid] !== undefined || authUids.has(uid);
    const personRefs = [
        ['Donations', donations, ['requestor.id', 'distributor.id', 'donorId']],
        ['BulkDonations', bulk, ['donorId']],
        ['Orders', orders, ['requestor.id']]
    ];
    for (const [name, docs, fields] of personRefs) {
        for (const [id, d] of Object.entries(docs)) {
            for (const f of fields) {
                const uid = getPath(d, f);
                if (typeof uid === 'string' && uid && !personKnown(uid))
                    add('dangling-person-ref', `${name}/${id}.${f}`, `${name}/${id}.${f} -> ${uid} has no Users doc or login`);
            }
        }
    }
    return out;
}

const violations = [];
const preexisting = [];
const warnings = [];
const now = findings(copy);
const before = earlier ? new Set(findings(earlier).map((f) => f.key)) : null;
for (const f of now) {
    if (before?.has(f.key)) preexisting.push(f);
    else if (!earlier && f.kind.startsWith('dangling-')) warnings.push(f);
    else violations.push(f.text);
}

const orgCount = Object.keys(col(copy, 'Organizations')).length;
console.log(`copy: ${copy.dir} (${copy.summary.projectId}, taken ${copy.summary.takenAt})`);
console.log(
    `organizations ${orgCount}, users ${Object.keys(col(copy, 'Users')).length}, logins ${copy.auth.length}, donations ${Object.keys(col(copy, 'Donations')).length}, orders ${Object.keys(col(copy, 'Orders')).length}, batches ${Object.keys(col(copy, 'BulkDonations')).length}`
);

if (flags['expect-gone-users']) {
    const uids = new Set(splitList(flags['expect-gone-users']));
    for (const u of copy.auth) if (uids.has(u.uid)) violations.push(`login ${u.uid} (${u.email}) still exists`);
    for (const uid of uids) if (col(copy, 'Users')[uid]) violations.push(`Users/${uid} still exists`);
    const refs = [
        ['Donations', ['requestor.id', 'distributor.id', 'donorId']],
        ['BulkDonations', ['donorId']],
        ['Orders', ['requestor.id']]
    ];
    for (const [name, fields] of refs) {
        for (const [id, d] of Object.entries(col(copy, name))) {
            for (const f of fields) if (uids.has(getPath(d, f))) violations.push(`${name}/${id}.${f} still -> ${getPath(d, f)}`);
        }
    }
    console.log(`expect-gone-users: checked ${uids.size}`);
}

if (flags['expect-gone-donations']) {
    const ids = new Set(splitList(flags['expect-gone-donations']));
    const paths = new Set([...ids].map((id) => `Donations/${id}`));
    for (const id of ids) if (col(copy, 'Donations')[id]) violations.push(`Donations/${id} still exists`);
    for (const [id, o] of Object.entries(col(copy, 'Orders'))) {
        for (const field of ['items', 'rejectedItems'])
            for (const r of o[field] ?? []) if (paths.has(refPath(r))) violations.push(`Orders/${id}.${field} still -> ${refPath(r)}`);
        for (const key of Object.keys(o.rejections ?? {})) if (ids.has(key)) violations.push(`Orders/${id}.rejections.${key} still there`);
    }
    for (const [id, b] of Object.entries(col(copy, 'BulkDonations')))
        for (const r of b.donations ?? []) if (paths.has(refPath(r))) violations.push(`BulkDonations/${id} still -> ${refPath(r)}`);
    for (const name of ['Users', 'Organizations']) {
        for (const [id, d] of Object.entries(col(copy, name)))
            for (const item of d.distributedItems ?? [])
                if (ids.has(item.id)) violations.push(`${name}/${id}.distributedItems still has ${item.tagNumber} ${item.id}`);
    }
    console.log(`expect-gone-donations: checked ${ids.size}`);
}

if (flags['expect-counts']) {
    for (const pair of splitList(flags['expect-counts'])) {
        const [name, n] = pair.split('=');
        const actual = name === 'logins' ? copy.auth.length : Object.keys(col(copy, name)).length;
        if (actual !== Number(n)) violations.push(`${name}: expected ${n}, found ${actual}`);
        else console.log(`count ${name} = ${actual} ok`);
    }
}

if (flags['expect-list-length']) {
    for (const pair of splitList(flags['expect-list-length'])) {
        const m = pair.match(/^([^/]+)\/([^.]+)\.([^=]+)=(\d+)$/);
        if (!m) fail(`bad --expect-list-length entry: ${pair}`);
        const [, name, id, field, n] = m;
        const doc = col(copy, name)[id];
        const value = doc ? getPath(doc, field) : undefined;
        const actual = Array.isArray(value) ? value.length : null;
        if (actual !== Number(n)) violations.push(`${name}/${id}.${field}: expected ${n} entries, found ${actual ?? 'no list'}`);
        else console.log(`list ${name}/${id}.${field} = ${actual} ok`);
    }
}

if (flags['expect-config']) {
    if (!earlier) fail('--expect-config needs --diff <earlier copy> to start from');
    const config = JSON.parse(readFileSync(resolve(flags['expect-config']), 'utf8'));
    const names = new Map(Object.entries(col(earlier, 'Organizations')).map(([id, o]) => [id, o.name]));
    for (const r of config.renames ?? []) if (names.has(r.id)) names.set(r.id, r.to);
    for (const m of config.merges ?? []) names.delete(m.spare);
    for (const d of config.deletes ?? []) names.delete(d.id);
    const live = new Map(Object.entries(col(copy, 'Organizations')).map(([id, o]) => [id, o.name]));
    for (const [id, name] of names) {
        if (!live.has(id)) violations.push(`expected organization ${id} "${name}" is missing`);
        else if (live.get(id) !== name) violations.push(`organization ${id}: expected "${name}", found "${live.get(id)}"`);
    }
    for (const [id, name] of live) if (!names.has(id)) violations.push(`unexpected organization ${id} "${name}"`);
    console.log(`expect-config: ${names.size} organizations expected`);
}

if (earlier) {
    const only = flags.collections ? new Set(splitList(flags.collections)) : null;
    const all = new Set([...Object.keys(copy.cols), ...Object.keys(earlier.cols)].filter((n) => !only || only.has(n)));
    console.log(`\ndiff against ${earlier.dir} (taken ${earlier.summary.takenAt}):`);
    let total = 0;
    for (const name of [...all].sort()) {
        const a = col(earlier, name);
        const b = col(copy, name);
        const added = Object.keys(b).filter((id) => !(id in a));
        const removed = Object.keys(a).filter((id) => !(id in b));
        const changed = Object.keys(b).filter((id) => id in a && !same(a[id], b[id]));
        if (!added.length && !removed.length && !changed.length) continue;
        total += added.length + removed.length + changed.length;
        console.log(`  ${name}: +${added.length} -${removed.length} ~${changed.length}`);
        if (flags['quiet-diff']) continue;
        for (const id of added) console.log(`     + ${name}/${id}`);
        for (const id of removed) console.log(`     - ${name}/${id}`);
        for (const id of changed) console.log(`     ~ ${name}/${id}: ${changedFields(a[id], b[id]).join(', ')}`);
    }
    const authA = new Map(earlier.auth.map((u) => [u.uid, u]));
    const authB = new Map(copy.auth.map((u) => [u.uid, u]));
    const authLines = [];
    for (const [uid, u] of authB) {
        if (!authA.has(uid)) authLines.push(`     + login ${uid} ${u.email}`);
        else if (!same(authA.get(uid), u)) authLines.push(`     ~ login ${uid} ${u.email}: ${changedFields(authA.get(uid), u).join(', ')}`);
    }
    for (const [uid, u] of authA) if (!authB.has(uid)) authLines.push(`     - login ${uid} ${u.email}`);
    if (authLines.length) {
        total += authLines.length;
        console.log(`  logins: ${authLines.length} changed`);
        if (!flags['quiet-diff']) for (const l of authLines) console.log(l);
    }
    if (total === 0) console.log('  no differences');
}

function changedFields(a, b, prefix = '', depth = 0) {
    const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
    const out = [];
    for (const k of keys) {
        const va = a?.[k];
        const vb = b?.[k];
        if (same(va, vb)) continue;
        const isMap = (v) => v && typeof v === 'object' && !Array.isArray(v) && !('_ts' in v) && !('_ref' in v);
        if (depth < 2 && isMap(va) && isMap(vb)) out.push(...changedFields(va, vb, `${prefix}${k}.`, depth + 1));
        else out.push(`${prefix}${k}${va === undefined ? ' (added)' : vb === undefined ? ' (removed)' : ''}`);
    }
    return out;
}

function countByKind(list) {
    const byKind = {};
    for (const f of list) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
    return Object.entries(byKind)
        .map(([k, n]) => `${k} ${n}`)
        .join(', ');
}
if (preexisting.length) console.log(`\nalready in the earlier copy (not failing): ${countByKind(preexisting)}`);
if (warnings.length) {
    console.log(`\nreferences to records that no longer exist (not failing without --diff; with --diff only new ones fail): ${countByKind(warnings)}`);
    if (flags.verbose) for (const f of warnings) console.log(`  ${f.text}`);
    else console.log('  --verbose lists them');
}
if (violations.length) {
    console.log(`\n${violations.length} violation(s):`);
    for (const v of violations) console.log(`  ${v}`);
    process.exit(1);
}
console.log('\nok');
