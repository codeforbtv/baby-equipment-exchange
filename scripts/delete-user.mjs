// Removes one user account without sending any email: backs up the Users doc, deletes it,
// then deletes the Auth record. The app's Reject button does the same deletes but also emails
// the address, which is wrong for test accounts.
//
//   node scripts/delete-user.mjs <uid>                      dry run against the env in .env.local
//   node scripts/delete-user.mjs <uid> --apply              write
//   node scripts/delete-user.mjs <uid> --apply --allow-prod required when .env.local points at prod
//   --gcloud-account <email>  use that account's gcloud credentials instead of the env service account
//
// Auth deletion goes through the Identity Toolkit REST API with the project as quota project,
// because the Admin SDK's auth calls fail under user credentials.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { initializeApp, applicationDefault, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const PROD_PROJECT = 'baby-equipment-exchange';
const argv = process.argv.slice(2);
const uid = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--gcloud-account');
const apply = argv.includes('--apply');
const allowProd = argv.includes('--allow-prod');
const gcloudAccount = argv.includes('--gcloud-account') ? argv[argv.indexOf('--gcloud-account') + 1] : null;
if (!uid) fail('usage: node scripts/delete-user.mjs <uid> [--apply] [--allow-prod] [--gcloud-account <email>]');

function fail(msg) {
    console.error(msg);
    process.exit(1);
}

function loadEnv() {
    const env = {};
    for (const line of readFileSync(resolve('.env.local'), 'utf8').split('\n')) {
        const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/\\n/g, '\n');
    }
    return env;
}

const env = loadEnv();
const projectId = env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
if (!projectId) fail('NEXT_PUBLIC_FIREBASE_PROJECT_ID missing from .env.local');
if (projectId === PROD_PROJECT && !allowProd) fail(`.env.local points at ${PROD_PROJECT}; pass --allow-prod to continue`);

let accessToken;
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
    accessToken = null;
    globalThis.__adminAuth = getAuth();
}

async function authRequest(method, body) {
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:${method}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'x-goog-user-project': projectId, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const json = await res.json();
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json;
}

async function lookupAuth() {
    if (!accessToken) {
        try {
            const u = await globalThis.__adminAuth.getUser(uid);
            return { email: u.email, claims: u.customClaims, lastSignIn: u.metadata.lastSignInTime };
        } catch (e) {
            if (e.code === 'auth/user-not-found') return null;
            throw e;
        }
    }
    const r = await authRequest('lookup', { localId: [uid] });
    const u = r.users?.[0];
    return u ? { email: u.email, claims: u.customAttributes, lastSignIn: u.lastLoginAt ? new Date(Number(u.lastLoginAt)).toISOString() : null } : null;
}

async function deleteAuth() {
    if (!accessToken) return globalThis.__adminAuth.deleteUser(uid);
    await authRequest('delete', { localId: uid });
}

const db = getFirestore();
console.log(`project: ${projectId}`);
console.log(`auth: ${gcloudAccount ? `gcloud ${gcloudAccount}` : 'env service account'}`);
console.log(`mode: ${apply ? 'APPLY' : 'dry-run'}`);

const snap = await db.collection('Users').doc(uid).get();
const doc = snap.exists ? snap.data() : null;
const auth = await lookupAuth();
console.log(`\nUsers/${uid}: ${doc ? `${doc.displayName} <${doc.email}> org=${doc.organization?.name ?? 'none'}` : 'MISSING'}`);
console.log(`Auth ${uid}: ${auth ? `${auth.email} claims=${JSON.stringify(auth.claims)} lastSignIn=${auth.lastSignIn}` : 'MISSING'}`);
if (!doc && !auth) fail('nothing to delete');

const refs = [];
for (const field of ['requestor.id', 'donorId', 'distributor.id']) {
    const q = await db.collection('Donations').where(field, '==', uid).get();
    if (!q.empty) refs.push(`${field}: ${q.size}`);
}
if (refs.length) fail(`donations still reference this user (${refs.join(', ')}); not deleting`);
console.log('no donations reference this user');

if (!apply) {
    console.log('\ndry-run complete; re-run with --apply to delete');
    process.exit(0);
}

const backupDir = resolve('../thoughts/shared/backups');
mkdirSync(backupDir, { recursive: true });
const backupPath = join(backupDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-delete-user-${uid}-${projectId}.json`);
writeFileSync(backupPath, JSON.stringify({ projectId, uid, users: doc, auth }, (k, v) => (v && typeof v.toDate === 'function' ? { _ts: v.toDate().toISOString() } : v), 2));
console.log(`\nbackup written to ${backupPath}`);

if (doc) {
    await db.collection('Users').doc(uid).delete();
    console.log('deleted Users doc');
}
if (auth) {
    await deleteAuth();
    console.log('deleted Auth record');
}
console.log('done; no email was sent');
