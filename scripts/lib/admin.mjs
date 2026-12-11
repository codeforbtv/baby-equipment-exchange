// Shared plumbing for the one-off data scripts: target selection, credentials, a JSON-safe encoding of
// Firestore values, an in-memory plan of document changes, chunked commits with an undo file, a
// field-level restore, Auth calls and gcloud storage calls.
//
// Target flags every script accepts:
//   (none)                     the project in .env.local
//   --env-file <path>          another env file, relative to the repo root (e.g. .env.prod.local)
//   --allow-prod               required whenever the env file points at prod, dry runs included
//   --gcloud-account <email>   use that gcloud login instead of the env service account; needed for photos
//   --emulator                 local emulators (Firestore 8080, Auth 9099), project demo-bee-rehearsal
//   --from-snapshot <dir>      plan against a local copy made by snapshot-firestore.mjs; never writes
//   --backup-dir <path>        where undo files go (default ../thoughts/shared/backups)
//   --apply                    write; without it every script only prints its plan
//   --restore <undo.json>      undo a run; dry run unless --apply; --force also overwrites fields changed since
//   --chunk-size <n>, --stop-after-chunks <n>   for rehearsing an interrupted run

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join, dirname, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { initializeApp, applicationDefault, cert } from 'firebase-admin/app';
import { DocumentReference, FieldValue, GeoPoint, Timestamp, getFirestore } from 'firebase-admin/firestore';

export const PROD_PROJECT = 'baby-equipment-exchange';
export const PROD_BUCKET = 'baby-equipment-exchange.appspot.com';
export const EMULATOR_PROJECT = 'demo-bee-rehearsal';
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const UNDO_FORMAT = 'bee-undo-v2';
const MODIFIED_AT_COLLECTIONS = new Set(['Users', 'Donations', 'Orders', 'Organizations']);
const COMMON_VALUE_FLAGS = ['--env-file', '--gcloud-account', '--backup-dir', '--restore', '--from-snapshot', '--chunk-size', '--stop-after-chunks'];
const COMMON_BOOL_FLAGS = ['--apply', '--allow-prod', '--emulator', '--force'];
export const ABSENT = Object.freeze({ _absent: true });

export function fail(message) {
    console.error(message);
    process.exit(1);
}

export function parseArgs({ value = [], bool = [], usage }) {
    const argv = process.argv.slice(2);
    const valueFlags = new Set([...COMMON_VALUE_FLAGS, ...value]);
    const boolFlags = new Set([...COMMON_BOOL_FLAGS, ...bool]);
    const flags = {};
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            console.log(usage);
            process.exit(0);
        }
        if (valueFlags.has(arg)) {
            const v = argv[++i];
            if (v === undefined || v.startsWith('--')) fail(`${arg} needs a value\n\n${usage}`);
            flags[arg.slice(2)] = v;
        } else if (boolFlags.has(arg)) {
            flags[arg.slice(2)] = true;
        } else if (arg.startsWith('--')) {
            fail(`unknown flag ${arg}\n\n${usage}`);
        } else {
            positional.push(arg);
        }
    }
    return { flags, positional };
}

export function splitList(value) {
    return (value ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

function loadEnv(path) {
    if (!existsSync(path)) fail(`env file not found: ${path}`);
    const env = {};
    for (const line of readFileSync(path, 'utf8').split('\n')) {
        const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/\\n/g, '\n');
    }
    return env;
}

function checkBucket(projectId, bucket) {
    if (!bucket) return null;
    if (bucket === PROD_BUCKET && projectId !== PROD_PROJECT) fail(`refusing: bucket ${bucket} is prod's but the project is ${projectId}`);
    if (!bucket.startsWith(`${projectId}.`)) fail(`refusing: bucket ${bucket} does not belong to ${projectId}`);
    return bucket;
}

export async function connect(flags, { script } = {}) {
    const backupDir = flags['backup-dir'] ? resolve(flags['backup-dir']) : resolve(REPO_ROOT, '..', 'thoughts', 'shared', 'backups');
    const ctx = {
        script,
        apply: !!flags.apply,
        force: !!flags.force,
        backupDir,
        chunkSize: flags['chunk-size'] ? Number(flags['chunk-size']) : 400,
        stopAfterChunks: flags['stop-after-chunks'] ? Number(flags['stop-after-chunks']) : null,
        gcloudAccount: flags['gcloud-account'] ?? null
    };
    if (!(ctx.chunkSize > 0 && ctx.chunkSize <= 500)) fail('--chunk-size must be 1-500');

    if (flags['from-snapshot']) {
        if (flags.emulator || flags['env-file'] || flags['gcloud-account'] || flags['allow-prod'])
            fail('--from-snapshot reads a local copy and takes no target flags');
        if (flags.apply || flags.restore) fail('--from-snapshot never writes; --apply and --restore are refused');
        const dir = resolve(flags['from-snapshot']);
        const summary = JSON.parse(readFileSync(join(dir, '_summary.json'), 'utf8'));
        Object.assign(ctx, { kind: 'snapshot', dir, projectId: summary.projectId, bucket: null, targetFlags: `--from-snapshot ${dir}` });
        ctx.auth = snapshotAuth(dir);
        console.log(`project: ${ctx.projectId} (local copy ${dir}, taken ${summary.takenAt})`);
        console.log('auth: none, offline');
        console.log('mode: dry-run (offline)');
        return ctx;
    }

    if (flags.emulator) {
        if (flags['env-file'] || flags['allow-prod']) fail('--emulator cannot be combined with --env-file or --allow-prod');
        process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
        process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
        initializeApp({ projectId: EMULATOR_PROJECT });
        const { getAuth } = await import('firebase-admin/auth');
        Object.assign(ctx, { kind: 'emulator', projectId: EMULATOR_PROJECT, bucket: null, targetFlags: '--emulator', db: getFirestore() });
        ctx.auth = adminSdkAuth(getAuth());
        console.log(`project: ${EMULATOR_PROJECT} (emulator)`);
        console.log('auth: emulator');
    } else {
        const envFile = flags['env-file'] ?? '.env.local';
        const env = loadEnv(isAbsolute(envFile) ? envFile : resolve(REPO_ROOT, envFile));
        const projectId = env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
        if (!projectId) fail(`NEXT_PUBLIC_FIREBASE_PROJECT_ID missing from ${envFile}`);
        if (projectId === PROD_PROJECT && !flags['allow-prod'])
            fail(`${envFile} points at ${PROD_PROJECT} (prod); pass --allow-prod to continue, even for a dry run`);
        const bucket = checkBucket(projectId, env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET);
        if (ctx.gcloudAccount) {
            const adc = join(homedir(), '.config/gcloud/legacy_credentials', ctx.gcloudAccount, 'adc.json');
            if (!existsSync(adc)) fail(`no gcloud login for ${ctx.gcloudAccount} (expected ${adc})`);
            process.env.GOOGLE_APPLICATION_CREDENTIALS = adc;
            initializeApp({ credential: applicationDefault(), projectId });
            ctx.auth = restAuth(projectId, ctx.gcloudAccount);
        } else {
            initializeApp({ credential: cert({ projectId, clientEmail: env.FIREBASE_CLIENT_EMAIL, privateKey: env.FIREBASE_PRIVATE_KEY }), projectId });
            const { getAuth } = await import('firebase-admin/auth');
            ctx.auth = adminSdkAuth(getAuth());
        }
        const targetFlags = [
            flags['env-file'] ? `--env-file ${envFile}` : '',
            projectId === PROD_PROJECT ? '--allow-prod' : '',
            ctx.gcloudAccount ? `--gcloud-account ${ctx.gcloudAccount}` : ''
        ]
            .filter(Boolean)
            .join(' ');
        Object.assign(ctx, { kind: 'live', projectId, bucket, envFile, targetFlags, db: getFirestore() });
        console.log(`project: ${projectId} (${envFile})${projectId === PROD_PROJECT ? '  ** PROD **' : ''}`);
        console.log(`auth: ${ctx.gcloudAccount ? `gcloud ${ctx.gcloudAccount}` : `service account ${env.FIREBASE_CLIENT_EMAIL}`}`);
    }
    console.log(`mode: ${flags.restore ? `RESTORE${ctx.apply ? '' : ' dry-run'}` : ctx.apply ? 'APPLY' : 'dry-run'}`);
    return ctx;
}

export function encode(value) {
    if (value === undefined) return ABSENT;
    if (value instanceof Timestamp) return { _ts: [value.seconds, value.nanoseconds] };
    if (value instanceof DocumentReference) return { _ref: value.path };
    if (value instanceof GeoPoint) return { _geo: [value.latitude, value.longitude] };
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)]));
    return value;
}

export function decode(db, value) {
    if (Array.isArray(value)) return value.map((v) => decode(db, v));
    if (value && typeof value === 'object') {
        if (value._absent === true) return FieldValue.delete();
        if (Array.isArray(value._ts)) return new Timestamp(value._ts[0], value._ts[1]);
        if (typeof value._ref === 'string') return db.doc(value._ref);
        if (Array.isArray(value._geo)) return new GeoPoint(value._geo[0], value._geo[1]);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(db, v)]));
    }
    return value;
}

export function isAbsent(value) {
    return value === undefined || (value && typeof value === 'object' && value._absent === true);
}

function stable(value) {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value);
}

export function same(a, b) {
    if (isAbsent(a) && isAbsent(b)) return true;
    return stable(a) === stable(b);
}

export function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function getPath(data, path) {
    let v = data;
    for (const key of path.split('.')) {
        if (!v || typeof v !== 'object' || Array.isArray(v) || !(key in v)) return ABSENT;
        v = v[key];
    }
    return v;
}

function setPath(data, path, value) {
    const keys = path.split('.');
    let v = data;
    for (const key of keys.slice(0, -1)) {
        if (!(key in v) || isAbsent(v[key])) v[key] = {};
        if (!v[key] || typeof v[key] !== 'object' || Array.isArray(v[key])) throw new Error(`cannot set ${path}: ${key} is not a map`);
        v = v[key];
    }
    const last = keys[keys.length - 1];
    if (isAbsent(value)) delete v[last];
    else v[last] = clone(value);
}

export function refPath(value) {
    return value && typeof value === 'object' && typeof value._ref === 'string' ? value._ref : null;
}

export async function loadCollections(ctx, names) {
    const store = {};
    for (const name of names) {
        const map = new Map();
        if (ctx.kind === 'snapshot') {
            const file = join(ctx.dir, `${name}.json`);
            if (existsSync(file)) for (const [id, data] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) map.set(id, { data });
        } else {
            const snap = await ctx.db.collection(name).get();
            for (const d of snap.docs) map.set(d.id, { data: encode(d.data()), updateTime: d.updateTime });
        }
        store[name] = map;
    }
    return store;
}

export class Plan {
    constructor(store) {
        this.store = store;
        this.stamp = encode(Timestamp.now());
        this.state = new Map();
        this.order = [];
    }

    get(col, id) {
        const s = this.state.get(`${col}/${id}`);
        if (s) return s.deleted ? undefined : s.data;
        return this.store[col]?.get(id)?.data;
    }

    *all(col) {
        for (const id of this.store[col]?.keys() ?? []) {
            const data = this.get(col, id);
            if (data) yield [id, data];
        }
    }

    exists(col, id) {
        return this.get(col, id) !== undefined;
    }

    entry(col, id) {
        const path = `${col}/${id}`;
        let s = this.state.get(path);
        if (!s) {
            const src = this.store[col]?.get(id);
            if (!src) throw new Error(`${path} does not exist`);
            s = { col, id, path, orig: src.data, data: clone(src.data), updateTime: src.updateTime, fields: new Map(), deleted: false };
            this.state.set(path, s);
            this.order.push(path);
        }
        if (s.deleted) throw new Error(`${path} is already deleted in this plan`);
        return s;
    }

    set(col, id, path, value) {
        const s = this.entry(col, id);
        const parent = [...s.fields.keys()].find((f) => path.startsWith(`${f}.`));
        if (!parent) {
            for (const f of [...s.fields.keys()]) if (f.startsWith(`${path}.`)) s.fields.delete(f);
            if (!s.fields.has(path)) s.fields.set(path, clone(getPath(s.orig, path)));
        }
        setPath(s.data, path, value);
    }

    addToArray(col, id, path, elements, keyOf = stable) {
        const current = getPath(this.get(col, id), path);
        const list = isAbsent(current) ? [] : current;
        if (!Array.isArray(list)) throw new Error(`${col}/${id}.${path} is not a list`);
        const have = new Set(list.map(keyOf));
        const added = [];
        for (const e of elements) {
            const k = keyOf(e);
            if (have.has(k)) continue;
            have.add(k);
            added.push(e);
        }
        if (added.length > 0) this.set(col, id, path, [...list, ...added]);
        return added;
    }

    removeFromArray(col, id, path, predicate) {
        const current = getPath(this.get(col, id), path);
        if (isAbsent(current)) return [];
        if (!Array.isArray(current)) throw new Error(`${col}/${id}.${path} is not a list`);
        const removed = current.filter(predicate);
        if (removed.length > 0)
            this.set(
                col,
                id,
                path,
                current.filter((e) => !predicate(e))
            );
        return removed;
    }

    delete(col, id) {
        this.entry(col, id).deleted = true;
    }

    writes() {
        const out = [];
        for (const path of this.order) {
            const s = this.state.get(path);
            if (s.deleted) {
                out.push({ type: 'delete', path, before: s.orig, updateTime: s.updateTime });
                continue;
            }
            const fields = {};
            for (const [f, before] of s.fields) {
                const after = getPath(s.data, f);
                if (!same(before, after)) fields[f] = { before, after };
            }
            if (Object.keys(fields).length === 0) continue;
            if (MODIFIED_AT_COLLECTIONS.has(s.col) && !fields.modifiedAt) fields.modifiedAt = { before: getPath(s.orig, 'modifiedAt'), after: this.stamp };
            out.push({ type: 'update', path, fields, updateTime: s.updateTime });
        }
        return out;
    }
}

export function summarizeWrites(writes) {
    const byCol = {};
    for (const w of writes) {
        const col = w.path.split('/')[0];
        byCol[col] ??= { update: 0, delete: 0, create: 0 };
        byCol[col][w.type]++;
    }
    return Object.entries(byCol)
        .map(
            ([col, c]) =>
                `${col}: ${[c.update && `${c.update} edited`, c.delete && `${c.delete} deleted`, c.create && `${c.create} created`].filter(Boolean).join(', ')}`
        )
        .join('; ');
}

export function printWrites(writes) {
    for (const w of writes) {
        if (w.type === 'delete') console.log(`   DELETE ${w.path}`);
        else if (w.type === 'create') console.log(`   CREATE ${w.path}`);
        else
            console.log(
                `   edit   ${w.path}: ${Object.keys(w.fields)
                    .filter((f) => f !== 'modifiedAt')
                    .join(', ')}`
            );
    }
}

function stampNow() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

export function newUndo(ctx, label, writes, extra = {}) {
    mkdirSync(ctx.backupDir, { recursive: true });
    const path = join(ctx.backupDir, `${stampNow()}-${ctx.script}-${label}-${ctx.projectId}.json`);
    const undo = {
        format: UNDO_FORMAT,
        script: ctx.script,
        projectId: ctx.projectId,
        ranAt: new Date().toISOString(),
        command: process.argv.slice(2).join(' '),
        committedWrites: 0,
        writes: writes.map((w) => Object.fromEntries(Object.entries(w).filter(([k]) => k !== 'updateTime'))),
        auth: { deleted: [] },
        photos: [],
        ...extra
    };
    saveUndo(path, undo);
    return { path, undo };
}

export function saveUndo(path, undo) {
    writeFileSync(path, JSON.stringify(undo, null, 1));
}

export async function commitWrites(ctx, writes, onChunk) {
    let chunks = 0;
    for (let i = 0; i < writes.length; i += ctx.chunkSize) {
        const batch = ctx.db.batch();
        for (const w of writes.slice(i, i + ctx.chunkSize)) {
            const ref = ctx.db.doc(w.path);
            const pre = w.updateTime ? [{ lastUpdateTime: w.updateTime }] : [];
            if (w.type === 'delete') batch.delete(ref, ...pre);
            else if (w.type === 'create') batch.create(ref, decode(ctx.db, w.after));
            else if (w.type === 'set') batch.set(ref, decode(ctx.db, w.after));
            else batch.update(ref, Object.fromEntries(Object.entries(w.fields).map(([f, { after }]) => [f, decode(ctx.db, after)])), ...pre);
        }
        await batch.commit();
        chunks++;
        const done = Math.min(i + ctx.chunkSize, writes.length);
        onChunk?.(done);
        console.log(`   committed ${done}/${writes.length}`);
        if (ctx.stopAfterChunks && chunks >= ctx.stopAfterChunks && done < writes.length) {
            console.log(`   stopping after ${chunks} chunk(s) as asked (--stop-after-chunks)`);
            process.exit(3);
        }
    }
}

export async function applyPlan(ctx, label, writes, { auth = { deleted: [] }, photos = [], before, after } = {}) {
    const { path, undo } = newUndo(ctx, label, writes, { auth, photos });
    console.log(`\nundo file written: ${path}`);
    if (before) await before(undo, () => saveUndo(path, undo));
    await commitWrites(ctx, writes, (done) => {
        undo.committedWrites = done;
        saveUndo(path, undo);
    });
    if (after) await after(undo, () => saveUndo(path, undo));
    console.log(`\nundo with: node scripts/${ctx.script}.mjs --restore ${path} ${ctx.targetFlags}`.trimEnd() + ' --apply');
    return path;
}

export function readUndo(file) {
    const undo = JSON.parse(readFileSync(resolve(file), 'utf8'));
    return undo.format === UNDO_FORMAT ? undo : null;
}

async function readDocs(ctx, paths) {
    const out = new Map();
    for (let i = 0; i < paths.length; i += 300) {
        const snaps = await ctx.db.getAll(...paths.slice(i, i + 300).map((p) => ctx.db.doc(p)));
        for (const s of snaps) out.set(s.ref.path, s.exists ? { data: encode(s.data()), updateTime: s.updateTime } : null);
    }
    return out;
}

function arrayMergeBack(current, before, after) {
    const b = isAbsent(before) ? [] : before;
    const added = after.filter((x) => !b.some((y) => same(x, y)));
    const removed = b.filter((x) => !after.some((y) => same(x, y)));
    const kept = current.filter((x) => !added.some((y) => same(x, y)));
    return [...kept, ...removed.filter((x) => !kept.some((y) => same(x, y)))];
}

export async function restoreUndo(ctx, file) {
    const undo = readUndo(file);
    if (!undo) return false;
    if (undo.projectId !== ctx.projectId) fail(`undo file is for ${undo.projectId}; this run targets ${ctx.projectId}`);
    console.log(`\nundoing ${undo.script} from ${undo.ranAt}: ${undo.writes.length} write(s) planned, ${undo.committedWrites} recorded as committed`);
    console.log(`   original command: ${undo.command}`);
    const current = await readDocs(ctx, [...new Set(undo.writes.map((w) => w.path))]);
    const writes = [];
    const tally = { restored: 0, notApplied: 0, merged: 0, skipped: 0, forced: 0 };
    for (const w of [...undo.writes].reverse()) {
        const cur = current.get(w.path);
        if (w.type === 'delete') {
            if (!cur) {
                writes.push({ type: 'create', path: w.path, after: w.before });
                console.log(`   recreate ${w.path}`);
                tally.restored++;
            } else if (same(cur.data, w.before)) {
                tally.notApplied++;
            } else if (ctx.force) {
                writes.push({ type: 'set', path: w.path, after: w.before });
                console.log(`   FORCE overwrite ${w.path} with its saved copy`);
                tally.forced++;
            } else {
                console.log(`   SKIP ${w.path}: exists again and differs from the saved copy (--force overwrites)`);
                tally.skipped++;
            }
            continue;
        }
        if (w.type === 'create') {
            if (cur && same(cur.data, w.after)) {
                writes.push({ type: 'delete', path: w.path, updateTime: cur.updateTime });
                console.log(`   delete ${w.path}`);
                tally.restored++;
            } else if (cur) {
                console.log(`   SKIP ${w.path}: changed since it was created`);
                tally.skipped++;
            }
            continue;
        }
        if (!cur) {
            console.log(`   SKIP ${w.path}: no longer exists`);
            tally.skipped++;
            continue;
        }
        const fields = {};
        const notes = [];
        for (const [f, { before, after }] of Object.entries(w.fields)) {
            const now = getPath(cur.data, f);
            if (same(now, after)) {
                fields[f] = { before: after, after: before };
                tally.restored++;
            } else if (same(now, before)) {
                tally.notApplied++;
            } else if (Array.isArray(now) && Array.isArray(after) && (Array.isArray(before) || isAbsent(before))) {
                fields[f] = { before: now, after: arrayMergeBack(now, before, after) };
                notes.push(`${f} merged back (list changed since)`);
                tally.merged++;
            } else if (ctx.force) {
                fields[f] = { before: now, after: before };
                notes.push(`${f} FORCED`);
                tally.forced++;
            } else {
                notes.push(`${f} changed since, skipped`);
                tally.skipped++;
            }
        }
        if (Object.keys(fields).length > 0) {
            writes.push({ type: 'update', path: w.path, fields, updateTime: cur.updateTime });
            console.log(`   put back ${w.path}: ${Object.keys(fields).join(', ')}${notes.length ? `  [${notes.join('; ')}]` : ''}`);
        } else if (notes.length) {
            console.log(`   ${w.path}: ${notes.join('; ')}`);
        }
    }

    const authToCreate = [];
    const authBlocked = [];
    const deletedLogins = undo.auth?.deleted ?? [];
    const allLogins = deletedLogins.length > 0 ? await ctx.auth.list() : [];
    for (const record of deletedLogins) {
        const existing = await ctx.auth.lookup(record.uid);
        if (existing) {
            if (sameEmail(existing.email, record.email) && same(existing.claims ?? null, record.claims ?? null)) {
                console.log(`   Auth ${record.uid}: already restored (${existing.email})`);
            } else {
                authBlocked.push(
                    `login ${record.uid} exists again as ${existing.email} claims=${JSON.stringify(existing.claims)}, not ${record.email} claims=${JSON.stringify(record.claims)}`
                );
            }
            continue;
        }
        const holders = record.email ? allLogins.filter((u) => u.uid !== record.uid && sameEmail(u.email, record.email)) : [];
        if (holders.length > 0) {
            authBlocked.push(
                `${record.email} now belongs to another login (${holders.map((u) => u.uid).join(', ')}); ${record.uid} cannot be recreated with it`
            );
            continue;
        }
        authToCreate.push(record);
        console.log(`   Auth ${record.uid}: recreate ${record.email} claims=${JSON.stringify(record.claims)} (no password)`);
    }
    if (authBlocked.length > 0) {
        for (const reason of authBlocked) console.log(`   BLOCKED: ${reason}`);
        fail(`\nrestore blocked: nothing was written. Free the email or remove the other login, then run the restore again.`);
    }
    const photosToUpload = [];
    for (const photo of undo.photos ?? []) {
        if (!photo.localFile) continue;
        if (!storageAvailable(ctx)) {
            console.log(`   photo ${photo.object}: not restored (no bucket access on this target; needs --gcloud-account)`);
            continue;
        }
        if (describeObject(ctx, photo.object)) console.log(`   photo ${photo.object}: already in ${ctx.bucket}`);
        else {
            photosToUpload.push(photo);
            console.log(`   photo ${photo.object}: upload from ${photo.localFile}`);
        }
    }
    console.log(
        `\nfields put back ${tally.restored}, never applied ${tally.notApplied}, lists merged back ${tally.merged}, skipped ${tally.skipped}${tally.forced ? `, forced ${tally.forced}` : ''}`
    );
    if (!ctx.apply) {
        console.log('restore dry-run complete; re-run with --apply to write');
        return true;
    }
    for (const record of authToCreate) {
        await ctx.auth.create(record);
        console.log(`   recreated login ${record.uid}`);
    }
    for (const photo of photosToUpload) {
        uploadObject(ctx, photo);
        if (!describeObject(ctx, photo.object)) fail(`upload of ${photo.object} did not land; Firestore not written. Run the restore again.`);
        console.log(`   uploaded ${photo.object}`);
    }
    await commitWrites(ctx, writes);
    console.log(`\nrestored${authToCreate.length ? '; recreated logins have no password until "Forgot password"' : ''}`);
    return true;
}

function sameEmail(a, b) {
    return (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
}

export async function loginsWithEmail(ctx, email, exceptUid) {
    if (!email) return [];
    return (await ctx.auth.list()).filter((u) => u.uid !== exceptUid && sameEmail(u.email, email));
}

function normalizeRestUser(u) {
    return {
        uid: u.localId,
        email: u.email ?? null,
        displayName: u.displayName ?? null,
        disabled: !!u.disabled,
        emailVerified: !!u.emailVerified,
        claims: u.customAttributes ? JSON.parse(u.customAttributes) : null
    };
}

function snapshotAuth(dir) {
    const file = join(dir, '_auth-users.json');
    const users = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).map(normalizeRestUser) : [];
    const byUid = new Map(users.map((u) => [u.uid, u]));
    const readOnly = () => fail('offline copy is read-only');
    return { lookup: async (uid) => byUid.get(uid) ?? null, list: async () => users, delete: readOnly, create: readOnly, import: readOnly };
}

function adminSdkAuth(auth) {
    const toRecord = (u) => ({
        uid: u.uid,
        email: u.email ?? null,
        displayName: u.displayName ?? null,
        disabled: u.disabled,
        emailVerified: u.emailVerified,
        claims: u.customClaims ?? null
    });
    return {
        async lookup(uid) {
            try {
                return toRecord(await auth.getUser(uid));
            } catch (e) {
                if (e.code === 'auth/user-not-found') return null;
                throw e;
            }
        },
        async list() {
            const out = [];
            let pageToken;
            do {
                const page = await auth.listUsers(1000, pageToken);
                out.push(...page.users.map(toRecord));
                pageToken = page.pageToken;
            } while (pageToken);
            return out;
        },
        delete: (uid) => auth.deleteUser(uid),
        async create(r) {
            await auth.createUser({
                uid: r.uid,
                email: r.email ?? undefined,
                disabled: !!r.disabled,
                emailVerified: !!r.emailVerified,
                ...(r.displayName ? { displayName: r.displayName } : {})
            });
            if (r.claims) await auth.setCustomUserClaims(r.uid, r.claims);
        },
        async import(records) {
            const result = await auth.importUsers(
                records.map((r) => ({
                    uid: r.uid,
                    email: r.email ?? undefined,
                    displayName: r.displayName ?? undefined,
                    disabled: !!r.disabled,
                    emailVerified: !!r.emailVerified,
                    customClaims: r.claims ?? undefined
                }))
            );
            if (result.failureCount > 0)
                throw new Error(`Auth import failed: ${result.errors.map((e) => `${records[e.index].uid}: ${e.error.message}`).join('; ')}`);
        }
    };
}

function restAuth(projectId, account) {
    let token = null;
    const accessToken = () => (token ??= execFileSync('gcloud', ['auth', 'print-access-token', `--account=${account}`], { encoding: 'utf8' }).trim());
    async function call(method, path, body) {
        const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${projectId}/${path}`, {
            method,
            headers: { Authorization: `Bearer ${accessToken()}`, 'x-goog-user-project': projectId, 'Content-Type': 'application/json' },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        const json = await res.json();
        if (json.error) throw new Error(`${path}: ${json.error.message}`);
        return json;
    }
    const toRest = (r) => ({
        localId: r.uid,
        ...(r.email ? { email: r.email } : {}),
        ...(r.displayName ? { displayName: r.displayName } : {}),
        disabled: !!r.disabled,
        emailVerified: !!r.emailVerified,
        ...(r.claims ? { customAttributes: JSON.stringify(r.claims) } : {})
    });
    return {
        async lookup(uid) {
            const r = await call('POST', 'accounts:lookup', { localId: [uid] });
            return r.users?.[0] ? normalizeRestUser(r.users[0]) : null;
        },
        async list() {
            const out = [];
            let pageToken = '';
            do {
                const r = await call('GET', `accounts:batchGet?maxResults=1000${pageToken ? `&nextPageToken=${pageToken}` : ''}`);
                out.push(...(r.users ?? []).map(normalizeRestUser));
                pageToken = r.nextPageToken ?? '';
            } while (pageToken);
            return out;
        },
        delete: (uid) => call('POST', 'accounts:delete', { localId: uid }),
        async create(r) {
            const { customAttributes, ...profile } = toRest(r);
            await call('POST', 'accounts', profile);
            if (customAttributes) await call('POST', 'accounts:update', { localId: r.uid, customAttributes });
        },
        async import(records) {
            const r = await call('POST', 'accounts:batchCreate', { users: records.map(toRest) });
            if (r.error?.length) throw new Error(`Auth import failed: ${JSON.stringify(r.error)}`);
        }
    };
}

function gcloudStorage(ctx, args) {
    if (!ctx.bucket) fail(`no storage bucket configured for ${ctx.projectId}`);
    if (!ctx.gcloudAccount) fail('photo steps need --gcloud-account');
    return execFileSync('gcloud', ['storage', ...args, `--account=${ctx.gcloudAccount}`, `--billing-project=${ctx.projectId}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
    });
}

function gsUrl(ctx, object) {
    checkBucket(ctx.projectId, ctx.bucket);
    return `gs://${ctx.bucket}/${object}`;
}

export function storageAvailable(ctx) {
    return ctx.kind === 'live' && !!ctx.bucket && !!ctx.gcloudAccount;
}

export function photoFromUrl(ctx, url) {
    if (typeof url !== 'string') return null;
    const firebase = url.match(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?#]+)(?:\?([^#]*))?/);
    const plain = url.match(/^(?:https:\/\/storage\.googleapis\.com\/|gs:\/\/)([^/]+)\/([^?#]+)/);
    let photo = null;
    if (firebase) photo = { object: decodeURIComponent(firebase[2]), token: new URLSearchParams(firebase[3] ?? '').get('token'), linkBucket: firebase[1] };
    else if (plain) photo = { object: decodeURIComponent(plain[2]), token: null, linkBucket: plain[1] };
    if (!photo) return null;
    if (ctx.bucket && photo.linkBucket !== ctx.bucket) photo.note = `link points at ${photo.linkBucket}; acting on ${ctx.bucket}`;
    return photo;
}

export function describeObject(ctx, object) {
    if (!storageAvailable(ctx)) return null;
    try {
        const info = JSON.parse(gcloudStorage(ctx, ['objects', 'describe', gsUrl(ctx, object), '--format=json']));
        return { contentType: info.content_type ?? null, metadata: info.custom_fields ?? {}, size: info.size ?? null };
    } catch (e) {
        if (String(e.stderr ?? e.message).includes('not found')) return null;
        throw e;
    }
}

export function downloadObject(ctx, object, localFile) {
    mkdirSync(dirname(localFile), { recursive: true });
    gcloudStorage(ctx, ['cp', gsUrl(ctx, object), localFile]);
    if (!existsSync(localFile)) throw new Error(`download of ${object} produced no file`);
}

export function removeObject(ctx, object) {
    gcloudStorage(ctx, ['rm', gsUrl(ctx, object)]);
}

export function uploadObject(ctx, photo) {
    const meta = Object.entries(photo.metadata ?? {}).map(([k, v]) => `${k}=${v}`);
    gcloudStorage(ctx, [
        'cp',
        photo.localFile,
        gsUrl(ctx, photo.object),
        ...(photo.contentType ? [`--content-type=${photo.contentType}`] : []),
        ...(meta.length ? [`--custom-metadata=${meta.join(',')}`] : [])
    ]);
}

export async function takeSnapshot(ctx, outDir, { collections } = {}) {
    mkdirSync(outDir, { recursive: true });
    const summary = { projectId: ctx.projectId, takenAt: new Date().toISOString(), collections: {} };
    const names = collections ?? (await ctx.db.listCollections()).map((c) => c.id);
    for (const name of names) {
        const snap = await ctx.db.collection(name).get();
        const docs = {};
        for (const d of snap.docs) docs[d.id] = encode(d.data());
        writeFileSync(join(outDir, `${name}.json`), JSON.stringify(docs, null, 1));
        summary.collections[name] = snap.size;
    }
    const users = await ctx.auth.list();
    const rest = users.map((u) => ({
        localId: u.uid,
        ...(u.email ? { email: u.email } : {}),
        ...(u.displayName ? { displayName: u.displayName } : {}),
        disabled: u.disabled,
        emailVerified: u.emailVerified,
        ...(u.claims ? { customAttributes: JSON.stringify(u.claims) } : {})
    }));
    writeFileSync(join(outDir, '_auth-users.json'), JSON.stringify(rest, null, 1));
    summary.authUsers = rest.length;
    writeFileSync(join(outDir, '_summary.json'), JSON.stringify(summary, null, 1));
    return summary;
}

export function todayLabel() {
    return new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York' });
}
