/**
 * @jest-environment node
 */

import { Donation } from '@/models/donation';
import { IUser } from '@/models/user';
import {
    buildRequestorOptions,
    buildRows,
    createDonorFilter,
    extractUniqueDonors,
    extractUniqueRequestors,
    OrgNameById,
    REPORT_PRESETS,
    uniqueDonorOptions,
    UserLookup,
    UserOrgLookup
} from './reportGridColumns';

// Builds a minimal Donation-like object with only the fields buildRows reads.
function makeDonation(fields: Partial<Donation>): Donation {
    return {
        id: 'd1',
        brand: '',
        model: '',
        category: '',
        status: 'requested',
        donorName: '',
        donorEmail: '',
        bulkCollection: '',
        getDaysInStorage: () => undefined,
        ...fields
    } as Donation;
}

const lookup: UserOrgLookup = { 'uid-1': { id: 'org-1', name: 'CVOEO' } };
const orgNames: OrgNameById = { 'org-1': 'CVOEO', 'org-2': 'Snapshot Org' };

describe('buildRows org attribution precedence', () => {
    test('requestor snapshot wins over join and distributor string', () => {
        const d = makeDonation({
            requestor: { id: 'uid-1', name: 'A', email: 'a@x.org', organization: { id: 'org-2', name: 'Snapshot Org' } },
            distributor: { id: 'uid-1', name: 'A', email: 'a@x.org', organization: 'Legacy Org' }
        });
        const [row] = buildRows([d], {}, lookup);
        expect(row.requestorOrg).toBe('Snapshot Org');
        expect(row.orgName).toBe('Snapshot Org');
        expect(row.distributorOrg).toBe('Legacy Org');
    });

    test('falls back to user join when no snapshot', () => {
        const d = makeDonation({
            requestor: { id: 'uid-1', name: 'A', email: 'a@x.org' },
            distributor: null
        });
        const [row] = buildRows([d], {}, lookup);
        expect(row.requestorOrg).toBe('CVOEO');
        expect(row.orgName).toBe('CVOEO');
    });

    test('falls back to distributor string when requestor has no org', () => {
        const d = makeDonation({
            requestor: { id: 'uid-unknown', name: 'B', email: 'b@x.org' },
            distributor: { id: 'uid-unknown', name: 'B', email: 'b@x.org', organization: 'THE Janet S. Munt Family Room' }
        });
        const [row] = buildRows([d], {}, lookup);
        expect(row.requestorOrg).toBe('');
        expect(row.orgName).toBe('THE Janet S. Munt Family Room');
        expect(row.distributorOrg).toBe('THE Janet S. Munt Family Room');
    });

    test('blank when no requestor org and no distributor', () => {
        const d = makeDonation({ requestor: { id: 'uid-unknown', name: 'B', email: 'b@x.org' }, distributor: null });
        const [row] = buildRows([d], {}, lookup);
        expect(row.requestorOrg).toBe('');
        expect(row.orgName).toBe('');
    });

    test('no requestor at all stays blank and does not hit the lookup', () => {
        const d = makeDonation({ requestor: null, distributor: null });
        const [row] = buildRows([d], {}, lookup);
        expect(row.requestorOrg).toBe('');
        expect(row.orgName).toBe('');
    });

    test('explicit null snapshot means no org at request time — does not fall back to join', () => {
        const d = makeDonation({
            requestor: { id: 'uid-1', name: 'A', email: 'a@x.org', organization: null },
            distributor: null
        });
        const [row] = buildRows([d], {}, lookup);
        expect(row.requestorOrg).toBe('');
        expect(row.orgName).toBe('');
    });

    test('stale snapshot name is canonicalized by org id', () => {
        const d = makeDonation({
            requestor: { id: 'uid-1', name: 'A', email: 'a@x.org', organization: { id: 'org-1', name: 'THE CVOEO (old name)' } },
            distributor: null
        });
        const [row] = buildRows([d], {}, lookup, orgNames);
        expect(row.requestorOrg).toBe('CVOEO');
        expect(row.orgName).toBe('CVOEO');
    });

    test('snapshot org id missing from canonical list falls back to stored name', () => {
        const d = makeDonation({
            requestor: { id: 'uid-9', name: 'C', email: 'c@x.org', organization: { id: 'org-gone', name: 'Deleted Org' } },
            distributor: null
        });
        const [row] = buildRows([d], {}, lookup, orgNames);
        expect(row.requestorOrg).toBe('Deleted Org');
        expect(row.orgName).toBe('Deleted Org');
    });
});

describe('extractUniqueRequestors / extractUniqueDonors', () => {
    test('requestor with no name is returned with an empty name and does not break the sort', () => {
        const nameless = makeDonation({ requestor: { id: 'uid-1', email: 'a@x.org' } as Donation['requestor'] });
        const named = makeDonation({ requestor: { id: 'uid-2', name: 'Zoe', email: 'z@x.org' } });
        const requestors = extractUniqueRequestors([nameless, named]);
        expect(requestors).toEqual([
            { id: 'uid-1', name: '', email: 'a@x.org' },
            { id: 'uid-2', name: 'Zoe', email: 'z@x.org' }
        ]);
    });

    test('requestor with no email is returned with an empty email', () => {
        const d = makeDonation({ requestor: { id: 'uid-1', name: 'A' } as Donation['requestor'] });
        expect(extractUniqueRequestors([d])).toEqual([{ id: 'uid-1', name: 'A', email: '' }]);
    });

    test('donor with an email but no name is returned with an empty name', () => {
        const nameless = makeDonation({ donorName: undefined, donorEmail: 'd@x.org' });
        const named = makeDonation({ donorName: 'Zoe', donorEmail: 'z@x.org' });
        const donors = extractUniqueDonors([nameless, named]);
        expect(donors).toEqual([
            { name: '', email: 'd@x.org' },
            { name: 'Zoe', email: 'z@x.org' }
        ]);
    });

    test('a donor can find both swings without including someone else using the same inbox', () => {
        const donations = [
            makeDonation({ tagNumber: 'SWI 34', donorName: 'Anon', donorEmail: 'info@example.org' }),
            makeDonation({ tagNumber: 'SWI 35', donorName: 'Sam Lee', donorEmail: 'Info@example.org' }),
            makeDonation({ tagNumber: 'SWI 36', donorName: ' sam lee ', donorEmail: 'info@example.org ' }),
            makeDonation({ tagNumber: 'SWI 37', donorName: 'Sam Lee', donorEmail: 'other@example.org' })
        ];
        const options = extractUniqueDonors(donations);
        expect(options).toHaveLength(3);
        const sam = options.find((option) => option.name === 'Sam Lee' && option.email.toLowerCase() === 'info@example.org')!;
        const rows = buildRows(donations).filter(createDonorFilter([sam]));
        expect(rows.map((row) => row.tagNumber)).toEqual(['SWI 35', 'SWI 36']);
        expect(rows.map((row) => row.donorEmail)).toEqual(['Info@example.org', 'info@example.org ']);
    });

    test('saved selections collapse case variants and still support multiple donors', () => {
        const selected = uniqueDonorOptions([
            { name: 'Pat', email: ' Contact@x.org' },
            { name: 'pat ', email: 'contact@x.org' },
            { name: 'Lee', email: 'contact@x.org' }
        ]);
        expect(selected).toHaveLength(2);
        const rows = buildRows(['Pat', 'Lee', 'Anon'].map((donorName) => makeDonation({ donorName, donorEmail: 'contact@x.org' })));
        expect(rows.filter(createDonorFilter(selected)).map((row) => row.donorName)).toEqual(['Pat', 'Lee']);
        expect(rows.filter(createDonorFilter([]))).toEqual(rows);
    });

    test('missing email falls back to the trimmed name and whitespace alone is skipped', () => {
        const donations = [
            makeDonation({ donorName: ' Pat ', donorEmail: '  ' }),
            makeDonation({ donorName: 'pat', donorEmail: undefined }),
            makeDonation({ donorName: '  ', donorEmail: ' ' })
        ];
        expect(extractUniqueDonors(donations)).toEqual([{ name: 'Pat', email: '' }]);
    });

    test('donor with neither name nor email is skipped', () => {
        expect(extractUniqueDonors([makeDonation({ donorName: undefined, donorEmail: undefined })])).toEqual([]);
    });
});

describe('buildRequestorOptions', () => {
    const user = (fields: Partial<IUser>): IUser => fields as IUser;

    test('includes accounts that have never requested anything, with a zero count', () => {
        const users = [user({ uid: 'uid-1', displayName: 'Manisha', email: 'm@x.org' }), user({ uid: 'uid-2', displayName: 'Dayva', email: 'd@x.org' })];
        const donations = [makeDonation({ requestor: { id: 'uid-2', name: 'Dayva', email: 'd@x.org' } })];
        expect(buildRequestorOptions(users, donations)).toEqual([
            { id: 'uid-2', name: 'Dayva', email: 'd@x.org', requestCount: 1 },
            { id: 'uid-1', name: 'Manisha', email: 'm@x.org', requestCount: 0 }
        ]);
    });

    test('keeps requestors whose account no longer exists and skips user docs without a uid', () => {
        const users = [user({ displayName: 'Ghost', email: 'g@x.org' })];
        const donations = [makeDonation({ requestor: { id: 'uid-gone', name: 'Former Staff', email: 'f@x.org' } })];
        expect(buildRequestorOptions(users, donations)).toEqual([{ id: 'uid-gone', name: 'Former Staff', email: 'f@x.org', requestCount: 1 }]);
    });

    test('falls back to email when the account has no display name', () => {
        const users = [user({ uid: 'uid-1', email: 'noname@x.org' })];
        expect(buildRequestorOptions(users, [])[0].name).toBe('noname@x.org');
    });
});

describe('buildRows requestor identity', () => {
    const accounts: UserLookup = { 'uid-1': { name: 'Wendy Rice', email: 'wendy@x.org' } };

    test('current account name and email win over the snapshot on the donation', () => {
        const d = makeDonation({ requestor: { id: 'uid-1', name: 'ws_rice', email: 'old@x.org' } });
        const [row] = buildRows([d], {}, {}, {}, accounts);
        expect(row.requestorName).toBe('Wendy Rice');
        expect(row.requestorEmail).toBe('wendy@x.org');
    });

    test('snapshot is kept when the account no longer exists', () => {
        const d = makeDonation({ requestor: { id: 'uid-gone', name: 'Former Staff', email: 'f@x.org' } });
        const [row] = buildRows([d], {}, {}, {}, accounts);
        expect(row.requestorName).toBe('Former Staff');
        expect(row.requestorEmail).toBe('f@x.org');
    });

    test('an account with a blank name falls back to the snapshot name', () => {
        const d = makeDonation({ requestor: { id: 'uid-2', name: 'Snapshot', email: 's@x.org' } });
        const [row] = buildRows([d], {}, {}, {}, { 'uid-2': { name: '', email: 'live@x.org' } });
        expect(row.requestorName).toBe('Snapshot');
        expect(row.requestorEmail).toBe('live@x.org');
    });
});

describe('REPORT_PRESETS', () => {
    test('By Requestor is gone and Product Lifecycle carries the requestor filter', () => {
        expect(Object.keys(REPORT_PRESETS)).toEqual(['lifecycle', 'organization', 'donor', 'raw']);
        expect(REPORT_PRESETS.lifecycle.filterWidget).toBe('requestor');
        expect(REPORT_PRESETS.lifecycle.requireRequestor).toBe(false);
    });
});
