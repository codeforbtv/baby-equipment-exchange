// Removes one user account without sending any email: backs up the Users doc, deletes it,
// then deletes the Auth record. The app's Reject button does the same deletes but also emails
// the address, which is wrong for test accounts.
//
//   node scripts/delete-user.mjs <uid>                      dry run against the env in .env.local
//   node scripts/delete-user.mjs <uid> --apply              write
//   node scripts/delete-user.mjs <uid> --apply --allow-prod required when the env file points at prod
//   node scripts/delete-user.mjs --restore <backup.json>    show what undoing that run would do; add --apply to do it
//   --env-file <path>         read this env file instead of .env.local (e.g. .env.prod.local)
//   --gcloud-account <email>  use that account's gcloud credentials instead of the env service account
//   --repoint-to <uid>        first move this user's item history to another user, then delete.
//                             Without it the script refuses when any donation references the user.
//
// --repoint-to rewrites requestor / distributor {id, name, email} and donorId on Donations, donorId on
// BulkDonations, requestor {id, name, email} on Orders, and unions distributedItems onto the kept user.
// Organization snapshots on those records are left alone.
//
// --restore puts back only what the run changed: the rewritten fields, the Users doc, the Auth record
// (same uid, email, claims). The password is not recoverable; the person uses "Forgot password".
//
// Auth calls go through the Identity Toolkit REST API with the project as quota project when
// --gcloud-account is used, because the Admin SDK's auth calls fail under user credentials.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { initializeApp, applicationDefault, cert } from 'firebase-admin/app';
import { DocumentReference, FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';

const PROD_PROJECT = 'baby-equipment-exchange';
const USAGE =
    'usage: node scripts/delete-user.mjs <uid> [--repoint-to <uid>] [--apply] [--allow-prod] [--env-file <path>] [--gcloud-account <email>]\n' +
    '       node scripts/delete-user.mjs --restore <backup.json> [--apply] [--allow-prod] [--env-file <path>] [--gcloud-account <email>]';
const argv = process.argv.slice(2);
const VALUE_FLAGS = ['--gcloud-account', '--repoint-to', '--env-file', '--restore'];

function fail(msg) {
    console.error(msg);
    process.exit(1);
}

function flagValue(name) {
    if (!argv.includes(name)) return null;
    const value = argv[argv.indexOf(name) + 1];
    if (!value || value.startsWith('--')) fail(`${name} needs a value`);
    return value;
}

const uid = argv.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(argv[i - 1]));
const apply = argv.includes('--apply');
const allowProd = argv.includes('--allow-prod');
const gcloudAccount = flagValue('--gcloud-account');
const repointTo = flagValue('--repoint-to');
const restoreFile = flagValue('--restore');
const envFile = flagValue('--env-file') ?? '.env.local';
if (!uid && !restoreFile) fail(USAGE);
if (uid && restoreFile) fail('--restore takes a backup file, not a uid');
if (repointTo && repointTo === uid) fail('--repoint-to must be a different user');

function loadEnv() {
    const env = {};
    for (const line of readFileSync(resolve(envFile), 'utf8').split('\n')) {
        const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/\\n/g, '\n');
    }
    return env;
}

const env = loadEnv();
const projectId = env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
if (!projectId) fail(`NEXT_PUBLIC_FIREBASE_PROJECT_ID missing from ${envFile}`);
if (projectId === PROD_PROJECT && !allowProd) fail(`${envFile} points at ${PROD_PROJECT}; pass --allow-prod to continue`);

let accessToken = null;
let adminAuth = null;
if (gcloudAccount) {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = join(homedir(), '.config/gcloud/legacy_credentials', gcloudAccount, 'adc.json');
    initializeApp({ credential: applicationDefault(), projectId });
    accessToken = execFileSync('gcloud', ['auth', 'print-access-token', `--account=${gcloudAccount}`], { encoding: 'utf8' }).trim();
} else {
    initializeApp({
        credential: cert({ projectId, clientEmail: env.FIREBASE_CLIENT_EMAIL, privateKey: env.FIREBASE_PRIVATE_KEY }),
        projectId
    });
    const { getAuth } = await import('firebase-admin/auth');
    adminAuth = getAuth();
}

async function authRequest(path, body) {
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${projectId}/${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'x-goog-user-project': projectId, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const json = await res.json();
    if (json.error) throw new Error(`${path}: ${json.error.message}`);
    return json;
}

async function lookupAuth(id) {
    if (adminAuth) {
        try {
            const u = await adminAuth.getUser(id);
            return {
                email: u.email,
                displayName: u.displayName ?? null,
                disabled: u.disabled,
                emailVerified: u.emailVerified,
                claims: u.customClaims ?? null,
                lastSignIn: u.metadata.lastSignInTime
            };
        } catch (e) {
            if (e.code === 'auth/user-not-found') return null;
            throw e;
        }
    }
    const r = await authRequest('accounts:lookup', { localId: [id] });
    const u = r.users?.[0];
    if (!u) return null;
    return {
        email: u.email,
        displayName: u.displayName ?? null,
        disabled: u.disabled ?? false,
        emailVerified: u.emailVerified ?? false,
        claims: u.customAttributes ? JSON.parse(u.customAttributes) : null,
        lastSignIn: u.lastLoginAt ? new Date(Number(u.lastLoginAt)).toISOString() : null
    };
}

async function deleteAuth(id) {
    if (adminAuth) return adminAuth.deleteUser(id);
    await authRequest('accounts:delete', { localId: id });
}

async function createAuth(id, record) {
    const claims = typeof record.claims === 'string' ? JSON.parse(record.claims) : (record.claims ?? null);
    const profile = {
        email: record.email,
        disabled: record.disabled ?? false,
        emailVerified: record.emailVerified ?? false,
        ...(record.displayName ? { displayName: record.displayName } : {})
    };
    if (adminAuth) {
        await adminAuth.createUser({ uid: id, ...profile });
        if (claims) await adminAuth.setCustomUserClaims(id, claims);
        return;
    }
    await authRequest('accounts', { localId: id, ...profile });
    if (claims) await authRequest('accounts:update', { localId: id, customAttributes: JSON.stringify(claims) });
}

// Firestore values that JSON cannot hold are tagged on the way out and rebuilt on the way in.
function encode(value) {
    if (value === undefined) return { _absent: true };
    if (value instanceof Timestamp) return { _ts: [value.seconds, value.nanoseconds] };
    if (value instanceof DocumentReference) return { _ref: value.path };
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)]));
    return value;
}

function decode(value) {
    if (Array.isArray(value)) return value.map(decode);
    if (value && typeof value === 'object') {
        if (value._absent === true) return FieldValue.delete();
        if (Array.isArray(value._ts)) return new Timestamp(value._ts[0], value._ts[1]);
        if (typeof value._ref === 'string') return db.doc(value._ref);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
    }
    return value;
}

function fieldAt(data, path) {
    return path.split('.').reduce((v, key) => (v && typeof v === 'object' ? v[key] : undefined), data);
}

const db = getFirestore();
console.log(`project: ${projectId} (${envFile})`);
console.log(`auth: ${gcloudAccount ? `gcloud ${gcloudAccount}` : 'env service account'}`);
console.log(`mode: ${restoreFile ? `RESTORE${apply ? '' : ' dry-run'}` : apply ? 'APPLY' : 'dry-run'}`);

if (restoreFile) await restore();
else await run();

async function run() {
    const snap = await db.collection('Users').doc(uid).get();
    const doc = snap.exists ? snap.data() : null;
    const auth = await lookupAuth(uid);
    console.log(`\nUsers/${uid}: ${doc ? `${doc.displayName} <${doc.email}> org=${doc.organization?.name ?? 'none'}` : 'MISSING'}`);
    console.log(`Auth ${uid}: ${auth ? `${auth.email} claims=${JSON.stringify(auth.claims)} lastSignIn=${auth.lastSignIn}` : 'MISSING'}`);
    if (!doc && !auth) fail('nothing to delete');

    const REFERENCES = [
        ['Donations', 'requestor.id', 'person'],
        ['Donations', 'distributor.id', 'person'],
        ['Donations', 'donorId', 'id'],
        ['BulkDonations', 'donorId', 'id'],
        ['Orders', 'requestor.id', 'person']
    ];
    const found = [];
    for (const [collection, field, kind] of REFERENCES) {
        const q = await db.collection(collection).where(field, '==', uid).get();
        if (!q.empty) found.push({ collection, field, kind, docs: q.docs });
    }
    const refSummary = found.map((f) => `${f.collection}.${f.field}: ${f.docs.length}`).join(', ');

    const updates = new Map();
    let addedItems = [];
    if (found.length === 0) {
        console.log('nothing references this user');
    } else if (!repointTo) {
        fail(`records still reference this user (${refSummary}); pass --repoint-to <uid> to move them first`);
    } else {
        const targetSnap = await db.collection('Users').doc(repointTo).get();
        if (!targetSnap.exists) fail(`--repoint-to ${repointTo}: no Users doc`);
        const target = targetSnap.data();
        if (!target.displayName || !target.email) fail(`--repoint-to ${repointTo}: Users doc has no displayName or email`);
        console.log(`\nmoving history to Users/${repointTo}: ${target.displayName} <${target.email}> org=${target.organization?.name ?? 'none'}`);
        if ((doc?.organization?.id ?? null) !== (target.organization?.id ?? null)) {
            console.log('   NOTE: the two users are on different organizations; organization snapshots on the moved records stay as they are');
        }
        for (const { collection, field, kind, docs } of found) {
            for (const d of docs) {
                const path = `${collection}/${d.id}`;
                const data = d.data();
                const change = updates.get(path) ?? { ref: d.ref, data: {}, before: { modifiedAt: encode(data.modifiedAt) } };
                const prefix = field.split('.')[0];
                const next =
                    kind === 'id'
                        ? { [field]: repointTo }
                        : { [`${prefix}.id`]: repointTo, [`${prefix}.name`]: target.displayName, [`${prefix}.email`]: target.email };
                for (const [key, value] of Object.entries(next)) {
                    change.data[key] = value;
                    change.before[key] = encode(fieldAt(data, key));
                }
                updates.set(path, change);
                console.log(`   ${path}${data.tagNumber ? ` (${data.tagNumber})` : ''}: ${field}`);
            }
        }
        const already = new Set((target.distributedItems ?? []).map((item) => item.id));
        addedItems = (doc?.distributedItems ?? []).filter((item) => !already.has(item.id));
        if (addedItems.length > 0) console.log(`   Users/${repointTo}: add ${addedItems.length} distributed item(s)`);
        if (updates.size > 450) fail(`${updates.size} records to rewrite; too many for one batch`);
    }

    if (!apply) {
        console.log(`\ndry-run complete; re-run with --apply to ${updates.size ? `rewrite ${updates.size} record(s) and ` : ''}delete`);
        return;
    }

    const backupDir = resolve('../thoughts/shared/backups');
    mkdirSync(backupDir, { recursive: true });
    const backupPath = join(backupDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-delete-user-${uid}-${projectId}.json`);
    const backup = {
        projectId,
        uid,
        users: doc ? encode(doc) : null,
        auth,
        repointTo,
        changes: [...updates.entries()].map(([path, change]) => ({ path, before: change.before })),
        addedItems
    };
    writeFileSync(backupPath, JSON.stringify(backup, null, 2));
    console.log(`\nbackup written to ${backupPath}`);

    if (updates.size > 0 || addedItems.length > 0) {
        const batch = db.batch();
        for (const { ref, data } of updates.values()) batch.update(ref, { ...data, modifiedAt: FieldValue.serverTimestamp() });
        if (addedItems.length > 0) batch.update(db.collection('Users').doc(repointTo), { distributedItems: FieldValue.arrayUnion(...addedItems) });
        await batch.commit();
        console.log(`moved history on ${updates.size} record(s) to ${repointTo}`);
    }

    if (doc) {
        await db.collection('Users').doc(uid).delete();
        console.log('deleted Users doc');
    }
    if (auth) {
        await deleteAuth(uid);
        console.log('deleted Auth record');
    }
    console.log('done; no email was sent');
    console.log(`undo with: node scripts/delete-user.mjs --restore ${backupPath} --apply`);
}

async function restore() {
    const backup = JSON.parse(readFileSync(resolve(restoreFile), 'utf8'));
    if (backup.projectId !== projectId) fail(`backup is for ${backup.projectId}, ${envFile} points at ${projectId}`);
    if (!Array.isArray(backup.changes)) fail('this backup predates --restore; put the Users doc back by hand from its "users" field');
    const id = backup.uid;
    console.log(`\nundoing the removal of ${id} (${backup.users?.email ?? backup.auth?.email ?? 'no email recorded'})`);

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
        } else {
            console.log(`   SKIP Users/${backup.repointTo}: no longer exists`);
        }
    }
    const userRef = db.collection('Users').doc(id);
    const userExists = (await userRef.get()).exists;
    if (backup.users && !userExists) {
        console.log(`   Users/${id}: recreate`);
        batch.set(userRef, decode(backup.users));
        writes++;
    } else if (backup.users) {
        console.log(`   SKIP Users/${id}: already exists`);
    }
    const authNow = await lookupAuth(id);
    const recreateAuth = backup.auth && !authNow;
    if (recreateAuth) console.log(`   Auth ${id}: recreate ${backup.auth.email} claims=${JSON.stringify(backup.auth.claims)} (no password)`);
    else if (backup.auth) console.log(`   SKIP Auth ${id}: already exists`);

    if (!apply) {
        console.log('\nrestore dry-run complete; re-run with --apply to write');
        return;
    }
    if (writes > 0) await batch.commit();
    if (recreateAuth) await createAuth(id, backup.auth);
    console.log(`\nrestored${recreateAuth ? '; the login has no password until the person uses "Forgot password"' : ''}`);
}
