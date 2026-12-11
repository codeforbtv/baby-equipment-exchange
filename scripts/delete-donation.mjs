// Deletes items completely: the Donations doc, every reference to it, and its photo files.
//
//   node scripts/delete-donation.mjs <donationId> [more ids] [--any-status] [--apply] [target flags]
//   node scripts/delete-donation.mjs --restore <undo.json> [--apply] [target flags]
//
// Per item:
//   - Orders holding it in items: the ref is removed; an order left with no item, rejected item or rejection is deleted
//   - Orders holding it in rejectedItems or rejections: that ref and that key are removed; the order stays
//   - BulkDonations holding it: the ref is removed; a batch left with no ref to an existing item is deleted
//   - its {id, tagNumber} entry in every Users and Organizations distributedItems list
//   - photo files named by images[] and imageCompressionUpdates[]
// Only items whose status is distributed, rejected or unavailable are accepted unless --any-status.
//
// Photos: the bucket is always the target project's (NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET), never the one in the
// photo link; only the object path is taken from the link. With --apply each photo is downloaded into
// <backup-dir>/<stamp>-delete-donation-photos/ first, and nothing is written if a download fails. Photo steps need
// --gcloud-account. The undo re-uploads them with their original content type and download token.

import { join } from 'node:path';
import {
    Plan,
    applyPlan,
    connect,
    describeObject,
    downloadObject,
    fail,
    getPath,
    isAbsent,
    loadCollections,
    parseArgs,
    photoFromUrl,
    printWrites,
    refPath,
    removeObject,
    restoreUndo,
    storageAvailable,
    summarizeWrites
} from './lib/admin.mjs';

const USAGE =
    'usage: node scripts/delete-donation.mjs <donationId> [more ids] [--any-status] [--apply] [target flags]\n       node scripts/delete-donation.mjs --restore <undo.json> [--apply] [target flags]';
const ALLOWED_STATUSES = ['distributed', 'rejected', 'unavailable'];
const { flags, positional: ids } = parseArgs({ bool: ['--any-status'], usage: USAGE });
if (ids.length === 0 && !flags.restore) fail(USAGE);
if (ids.length > 0 && flags.restore) fail('--restore takes an undo file, not ids');

const ctx = await connect(flags, { script: 'delete-donation' });

if (flags.restore) {
    if (!(await restoreUndo(ctx, flags.restore))) fail('not an undo file from this tooling');
} else {
    await run();
}

function photosOf(donation) {
    const objects = new Map();
    const addUrl = (url) => {
        const p = photoFromUrl(ctx, url);
        if (p && !objects.has(p.object)) objects.set(p.object, p);
        else if (!p && url) console.log(`   NOTE unrecognized photo link, not handled: ${String(url).slice(0, 80)}`);
    };
    for (const url of donation.images ?? []) addUrl(url);
    for (const u of donation.imageCompressionUpdates ?? []) {
        addUrl(u.oldUrl);
        addUrl(u.newUrl);
        for (const name of [u.sourceObjectName, u.compressedObjectName]) if (name && !objects.has(name)) objects.set(name, { object: name });
    }
    return [...objects.values()];
}

async function run() {
    const plan = new Plan(await loadCollections(ctx, ['Donations', 'Orders', 'BulkDonations', 'Users', 'Organizations']));
    const idSet = new Set(ids);
    const refs = new Set(ids.map((id) => `Donations/${id}`));
    const photos = [];
    let blocked = false;

    for (const id of ids) {
        const d = plan.get('Donations', id);
        if (!d) {
            console.log(`\nDonations/${id}: does not exist; cleaning any references left behind`);
            continue;
        }
        console.log(
            `\nDonations/${id}: ${d.tagNumber} "${[d.brand, d.model].filter(Boolean).join(' ')}" status=${d.status} donor=${d.donorName ?? ''} batch=${d.bulkCollection ?? 'none'}`
        );
        if (!ALLOWED_STATUSES.includes(d.status) && !flags['any-status']) {
            console.log(`   BLOCKED: status "${d.status}" is not ${ALLOWED_STATUSES.join(', ')}; pass --any-status if this is really meant`);
            blocked = true;
        }
        for (const p of photosOf(d)) {
            const info = storageAvailable(ctx) ? describeObject(ctx, p.object) : undefined;
            const state =
                info === undefined ? 'not checked (no bucket access on this target)' : info ? `found, ${info.size} bytes` : `NOT FOUND in ${ctx.bucket}`;
            console.log(`   photo ${p.object}: ${state}${p.note ? ` (${p.note})` : ''}`);
            photos.push({ ...p, donationId: id, exists: !!info });
        }
    }
    if (blocked) fail('\nblocked; nothing written');

    const touchedOrders = new Set();
    for (const [id, o] of plan.all('Orders')) {
        const fromItems = plan.removeFromArray('Orders', id, 'items', (r) => refs.has(refPath(r)));
        const fromRejected = plan.removeFromArray('Orders', id, 'rejectedItems', (r) => refs.has(refPath(r)));
        const keys = Object.keys(o.rejections ?? {}).filter((k) => idSet.has(k));
        for (const k of keys) plan.set('Orders', id, `rejections.${k}`, { _absent: true });
        if (fromItems.length + fromRejected.length + keys.length === 0) continue;
        console.log(
            `   Orders/${id} (${o.requestor?.name ?? 'no requestor'}, ${o.status}): remove ${[fromItems.length && 'item', fromRejected.length && 'rejected item', keys.length && 'rejection'].filter(Boolean).join(', ')}`
        );
        if (fromItems.length > 0) touchedOrders.add(id);
    }
    for (const id of touchedOrders) {
        const o = plan.get('Orders', id);
        const rejections = getPath(o, 'rejections');
        const empty = (o.items ?? []).length === 0 && (o.rejectedItems ?? []).length === 0 && (isAbsent(rejections) || Object.keys(rejections).length === 0);
        if (empty) {
            plan.delete('Orders', id);
            console.log(`   Orders/${id}: nothing left in it, delete`);
        }
    }

    for (const [id, b] of plan.all('BulkDonations')) {
        const removed = plan.removeFromArray('BulkDonations', id, 'donations', (r) => refs.has(refPath(r)));
        if (removed.length === 0) continue;
        const remaining = plan.get('BulkDonations', id).donations ?? [];
        const live = remaining.filter((r) => {
            const path = refPath(r);
            return path?.startsWith('Donations/') && !refs.has(path) && plan.exists('Donations', path.slice('Donations/'.length));
        });
        console.log(`   BulkDonations/${id} (${b.donorName ?? ''}): remove ${removed.length} ref(s); ${live.length} item(s) left`);
        if (live.length === 0) {
            plan.delete('BulkDonations', id);
            console.log(`   BulkDonations/${id}: no item left, delete`);
        }
    }

    for (const col of ['Users', 'Organizations']) {
        for (const [id, doc] of plan.all(col)) {
            const removed = plan.removeFromArray(col, id, 'distributedItems', (item) => idSet.has(item?.id));
            if (removed.length > 0) console.log(`   ${col}/${id} (${doc.name ?? doc.email}): remove distributed ${removed.map((i) => i.tagNumber).join(', ')}`);
        }
    }

    for (const id of ids) if (plan.exists('Donations', id)) plan.delete('Donations', id);

    const writes = plan.writes();
    const existing = photos.filter((p) => p.exists);
    console.log(
        `\nplanned: ${summarizeWrites(writes)}; photo files: ${existing.length} to save locally and remove${photos.length > existing.length ? ` (${photos.length - existing.length} not found or not checked)` : ''}`
    );
    printWrites(writes);
    if (!ctx.apply) {
        console.log('\ndry-run complete; re-run with --apply to write');
        return;
    }
    if (photos.length > 0 && ctx.kind === 'live' && !storageAvailable(ctx))
        fail('these items have photos; pass --gcloud-account so they can be saved and removed');

    const photoDir = join(ctx.backupDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-delete-donation-photos`);
    await applyPlan(ctx, ids.length === 1 ? ids[0] : `${ids.length}-items`, writes, {
        before: async (undo, save) => {
            for (const p of existing) {
                const info = describeObject(ctx, p.object);
                const localFile = join(photoDir, p.object.replace(/\//g, '__'));
                downloadObject(ctx, p.object, localFile);
                undo.photos.push({
                    object: p.object,
                    donationId: p.donationId,
                    localFile,
                    contentType: info?.contentType ?? null,
                    metadata: info?.metadata ?? {},
                    size: info?.size ?? null
                });
                save();
                console.log(`   saved ${p.object} -> ${localFile}`);
            }
        },
        after: async (undo, save) => {
            for (const p of undo.photos) {
                removeObject(ctx, p.object);
                p.removed = true;
                save();
                console.log(`   removed ${p.object} from ${ctx.bucket}`);
            }
        }
    });
}
