import { Chip } from '@mui/material';
import { GridColDef, GridColumnVisibilityModel, GridSortModel } from '@mui/x-data-grid';
import { Timestamp } from 'firebase/firestore';
import { Donation } from '@/models/donation';
import { IUser } from '@/models/user';
import { formatReportDate } from '@/utils/formatReportDate';
import { getStatusChipProps } from '@/utils/statusChipProps';
import ReportImagesCell from './ReportImagesCell';

export interface ReportRow {
    id: string;
    tagNumber: string;
    brand: string;
    model: string;
    category: string;
    status: string;
    donorName: string;
    donorEmail: string;
    donorId: string;
    createdAt: Date | null;
    modifiedAt: Date | null;
    firstReceivedAt: Date | null;
    dateAccepted: Date | null;
    dateReceived: Date | null;
    dateRequested: Date | null;
    dateDistributed: Date | null;
    daysInStorage: number | null;
    description: string;
    notes: string;
    bulkCollection: string;
    images: string;
    requestorId: string;
    requestorName: string;
    requestorEmail: string;
    requestorOrg: string;
    distributorName: string;
    distributorEmail: string;
    distributorOrg: string;
    orgName: string;
    orgCounty: string;
    orgPhone: string;
    orgTags: string;
}

export type OrgLookup = Record<string, { county?: string; phone?: string; tags?: string[] }>;

export type UserOrgLookup = Record<string, { id: string; name: string }>;

export type UserLookup = Record<string, { name: string; email: string }>;

export type OrgNameById = Record<string, string>;

function toDate(ts: Timestamp | null | undefined): Date | null {
    if (!ts) return null;
    try {
        return ts.toDate();
    } catch {
        return null;
    }
}

export function buildRows(
    donations: Donation[],
    orgLookup: OrgLookup = {},
    userOrgLookup: UserOrgLookup = {},
    orgNameById: OrgNameById = {},
    userLookup: UserLookup = {}
): ReportRow[] {
    return donations.map((donation) => {
        const requestorId = donation.requestor?.id ?? '';
        // The donation carries the requestor's name and email as they were at request time.
        // Admins correct display names after the fact (ws_rice -> Wendy Rice), so the live
        // account wins and the snapshot only covers accounts that no longer exist.
        const requestorAccount = requestorId ? userLookup[requestorId] : undefined;
        // organization === null is a real snapshot ("had no org at request time") and must not
        // fall through to the live join; only a missing field (legacy row) uses the join.
        const requestorOrgRef =
            donation.requestor && donation.requestor.organization !== undefined
                ? donation.requestor.organization
                : requestorId
                  ? userOrgLookup[requestorId]
                  : undefined;
        const requestorOrg = requestorOrgRef ? (orgNameById[requestorOrgRef.id] ?? requestorOrgRef.name) : '';
        const distributorOrg = donation.distributor?.organization ?? '';
        const orgName = requestorOrg || distributorOrg;
        const orgData = orgName ? orgLookup[orgName] : undefined;
        return {
            id: donation.id,
            tagNumber: donation.tagNumber ?? '',
            brand: donation.brand,
            model: donation.model,
            category: donation.category,
            status: donation.status,
            donorName: donation.donorName,
            donorEmail: donation.donorEmail,
            donorId: donation.donorId ?? '',
            createdAt: toDate(donation.createdAt),
            modifiedAt: toDate(donation.modifiedAt),
            firstReceivedAt: toDate(donation.firstReceivedAt),
            dateAccepted: toDate(donation.dateAccepted),
            dateReceived: toDate(donation.dateReceived),
            dateRequested: toDate(donation.dateRequested),
            dateDistributed: toDate(donation.dateDistributed),
            daysInStorage: donation.getDaysInStorage() ?? null,
            description: donation.description ?? '',
            notes: donation.notes?.join('; ') ?? '',
            bulkCollection: donation.bulkCollection,
            images: donation.images?.join(', ') ?? '',
            requestorId: requestorId,
            requestorName: requestorAccount?.name || donation.requestor?.name || '',
            requestorEmail: requestorAccount?.email || donation.requestor?.email || '',
            requestorOrg: requestorOrg,
            distributorName: donation.distributor?.name ?? '',
            distributorEmail: donation.distributor?.email ?? '',
            distributorOrg: distributorOrg,
            orgName: orgName,
            orgCounty: orgData?.county ?? '',
            orgPhone: orgData?.phone ?? '',
            orgTags: orgData?.tags?.join(', ') ?? ''
        };
    });
}

export function extractUniqueRequestors(donations: Donation[]): { id: string; name: string; email: string }[] {
    const map = new Map<string, { id: string; name: string; email: string }>();
    for (const d of donations) {
        if (d.requestor && !map.has(d.requestor.id)) {
            map.set(d.requestor.id, { id: d.requestor.id, name: d.requestor.name ?? '', email: d.requestor.email ?? '' });
        }
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export interface RequestorOption {
    id: string;
    name: string;
    email: string;
    requestCount?: number;
}

// Every account is offered as a requestor, not just people who already have a donation
// against their name; otherwise staff who have never requested anything are missing from
// the dropdown and look like a data gap. Requestors on donations whose account no longer
// exists are kept so historical rows stay reachable.
export function buildRequestorOptions(users: IUser[], donations: Donation[]): RequestorOption[] {
    const counts = new Map<string, number>();
    for (const d of donations) {
        if (d.requestor?.id) counts.set(d.requestor.id, (counts.get(d.requestor.id) ?? 0) + 1);
    }
    const map = new Map<string, RequestorOption>();
    for (const u of users) {
        if (!u.uid) continue;
        map.set(u.uid, { id: u.uid, name: u.displayName || u.email || '', email: u.email ?? '', requestCount: counts.get(u.uid) ?? 0 });
    }
    for (const r of extractUniqueRequestors(donations)) {
        if (!map.has(r.id)) map.set(r.id, { ...r, requestCount: counts.get(r.id) ?? 0 });
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export interface DonorOption {
    name: string;
    email: string;
}

// Organizations submit donations for different people through one inbox. Compare both
// fields without changing the original values shown in report rows and exports.
export function donorKey(name: string, email: string): string {
    return JSON.stringify([(name ?? '').trim().toLowerCase(), (email ?? '').trim().toLowerCase()]);
}

export function createDonorFilter(options: DonorOption[]) {
    const keys = new Set(options.map((option) => donorKey(option.name, option.email)));
    return (row: ReportRow) => keys.size === 0 || keys.has(donorKey(row.donorName, row.donorEmail));
}

export function uniqueDonorOptions(options: DonorOption[]): DonorOption[] {
    const map = new Map<string, DonorOption>();
    for (const option of options) {
        const name = (option.name ?? '').trim();
        const email = typeof option.email === 'string' ? option.email.trim() : '';
        if (!name && !email) continue;
        const key = donorKey(name, email);
        if (!map.has(key)) map.set(key, { name, email });
    }
    return Array.from(map.values());
}

export function extractUniqueDonors(donations: Donation[]): DonorOption[] {
    const options = donations.map((d) => ({ name: d.donorName, email: d.donorEmail }));
    return uniqueDonorOptions(options).sort((a, b) => a.name.localeCompare(b.name));
}

const PAGE_SIZE_STEPS = [25, 50, 100, 250, 500];

// Offering 500 rows per page when 63 exist is noise — cut the list at the first size
// that already fits every row.
export function pageSizeOptionsFor(rowCount: number): number[] {
    const cutoff = PAGE_SIZE_STEPS.findIndex((size) => size >= rowCount);
    return cutoff === -1 ? PAGE_SIZE_STEPS : PAGE_SIZE_STEPS.slice(0, cutoff + 1);
}

function dateColumn(field: string, headerName: string, description?: string): GridColDef<ReportRow> {
    return {
        field,
        headerName,
        description,
        type: 'date',
        width: 130,
        valueFormatter: formatReportDate
    };
}

export const reportGridColumns: GridColDef<ReportRow>[] = [
    { field: 'tagNumber', headerName: 'Tag #', width: 90, description: 'Physical inventory tag on the item' },
    { field: 'brand', headerName: 'Brand', width: 130, description: 'Item brand as entered at donation' },
    { field: 'model', headerName: 'Model', width: 150, description: 'Item model as entered at donation' },
    { field: 'category', headerName: 'Category', width: 140, description: 'Item category as entered at donation' },
    {
        field: 'status',
        headerName: 'Status',
        width: 150,
        description: 'Current lifecycle status of the item',
        renderCell: (params) => (params.value ? <Chip size="small" {...getStatusChipProps(params.value)} /> : null),
        valueFormatter: (value: string) => (value ? getStatusChipProps(value).label : '')
    },
    { field: 'requestorName', headerName: 'Requestor', width: 150, description: 'User who placed the request for this item' },
    { field: 'requestorEmail', headerName: 'Requestor Email', width: 200, description: 'Email of the user who placed the request' },
    { field: 'requestorOrg', headerName: 'Requestor Org', width: 180, description: 'Organization the requestor belongs to' },
    { field: 'donorName', headerName: 'Donor', width: 150, description: 'Person who donated the item' },
    { field: 'donorEmail', headerName: 'Donor Email', width: 200, description: 'Email of the person who donated the item' },
    { field: 'donorId', headerName: 'Donor ID', width: 200, description: 'System id of the person who donated the item' },
    dateColumn('createdAt', 'Donation Date', 'When the donation was created in the system'),
    dateColumn('dateAccepted', 'Date Accepted', 'When staff accepted the donation'),
    dateColumn('dateReceived', 'Date Received', 'When the item most recently arrived in storage'),
    dateColumn('firstReceivedAt', 'First Received', 'When the item first arrived in storage'),
    dateColumn('dateRequested', 'Date Requested', 'When the current request for this item was placed'),
    dateColumn('dateDistributed', 'Date Distributed', 'When the item was physically handed off'),
    dateColumn('modifiedAt', 'Last Modified', 'Last time any field on this record changed'),
    {
        field: 'daysInStorage',
        headerName: 'Days in Storage',
        type: 'number',
        width: 130,
        description: 'Days between arrival in storage and distribution (or today)'
    },
    {
        field: 'distributorName',
        headerName: 'Distributed To',
        width: 150,
        description: 'User the item was handed off to at distribution (copied from requestor at handoff)'
    },
    { field: 'distributorEmail', headerName: 'Distributed To (Email)', width: 200, description: 'Email of the user the item was handed to' },
    { field: 'distributorOrg', headerName: 'Distributed To (Org)', width: 170, description: 'Organization recorded at handoff' },
    {
        field: 'orgName',
        headerName: 'Organization',
        width: 180,
        description: "Requestor's organization, falling back to the distributed-to organization"
    },
    { field: 'orgCounty', headerName: 'County', width: 120, description: 'County of that organization' },
    { field: 'orgPhone', headerName: 'Org Phone', width: 130, description: 'Phone number of that organization' },
    { field: 'orgTags', headerName: 'Org Tags', width: 160, description: 'Tags on that organization' },
    { field: 'description', headerName: 'Description', width: 200, description: 'Free-text description of the item' },
    { field: 'notes', headerName: 'Notes', width: 200, description: 'Staff notes on this record' },
    { field: 'bulkCollection', headerName: 'Collection Group', width: 150, description: 'Internal batch id for items submitted as one bulk donation' },
    {
        field: 'images',
        headerName: 'Images',
        width: 200,
        sortable: false,
        description: 'Photos attached to the donation — click to open full size',
        renderCell: (params) => (params.value ? <ReportImagesCell value={params.value as string} /> : null)
    }
];

// Captions are read off the column defs so each date's definition lives in exactly one place.
export const dateFilterFields: { field: keyof ReportRow; label: string; description: string }[] = (
    [
        { field: 'createdAt', label: 'Donation Date' },
        { field: 'dateAccepted', label: 'Date Accepted' },
        { field: 'dateReceived', label: 'Date Received' },
        { field: 'firstReceivedAt', label: 'First Received' },
        { field: 'dateRequested', label: 'Date Requested' },
        { field: 'dateDistributed', label: 'Date Distributed' }
    ] as { field: keyof ReportRow; label: string }[]
).map((option) => ({ ...option, description: reportGridColumns.find((col) => col.field === option.field)?.description ?? '' }));

// What Wendy watches day-to-day on the lifecycle tab. Reserved stays in even though her
// spoken list omitted it — hiding mid-pipeline items would read as data loss.
export const lifecycleDefaultStatuses = ['available', 'requested', 'reserved', 'distributed', 'unavailable'];

// The organization tab is about the request pipeline; earlier statuses have no requestor
// and therefore blank org/requestor columns.
export const requestDefaultStatuses = ['requested', 'reserved', 'distributed'];

export const allStatuses = [
    'in processing',
    'pending delivery',
    'available',
    'reserved',
    'requested',
    'distributed',
    'rejected',
    'unavailable',
    'not-received'
];

export type DonationReportType = 'lifecycle' | 'organization' | 'donor' | 'raw';

export type ReportType = DonationReportType | 'users';

export interface ReportPreset {
    visibleColumns: string[];
    sortModel: GridSortModel;
    defaultStatuses: string[];
    filterWidget: 'none' | 'organization' | 'requestor' | 'donor';
    requireRequestor: boolean;
    fileName: string;
}

const lifecycleVisibleColumns = [
    'tagNumber',
    'brand',
    'model',
    'category',
    'status',
    'requestorName',
    'donorName',
    'createdAt',
    'dateRequested',
    'dateDistributed',
    'daysInStorage'
];

export const REPORT_PRESETS: Record<DonationReportType, ReportPreset> = {
    lifecycle: {
        visibleColumns: lifecycleVisibleColumns,
        sortModel: [{ field: 'status', sort: 'asc' }],
        defaultStatuses: lifecycleDefaultStatuses,
        filterWidget: 'requestor',
        requireRequestor: false,
        fileName: 'product_lifecycle'
    },
    organization: {
        visibleColumns: [...lifecycleVisibleColumns, 'requestorOrg'],
        sortModel: [{ field: 'orgName', sort: 'asc' }],
        defaultStatuses: requestDefaultStatuses,
        filterWidget: 'organization',
        requireRequestor: false,
        fileName: 'donations_by_organization'
    },
    donor: {
        visibleColumns: ['donorName', 'donorEmail', 'tagNumber', 'brand', 'model', 'category', 'status', 'createdAt', 'dateAccepted'],
        sortModel: [{ field: 'donorName', sort: 'asc' }],
        defaultStatuses: allStatuses,
        filterWidget: 'donor',
        requireRequestor: false,
        fileName: 'donations_by_donor'
    },
    raw: {
        visibleColumns: reportGridColumns.map((col) => col.field),
        sortModel: [],
        defaultStatuses: allStatuses,
        filterWidget: 'none',
        requireRequestor: false,
        fileName: 'raw_export'
    }
};

export function buildColumnVisibilityModel(visibleColumns: string[]): GridColumnVisibilityModel {
    const model: GridColumnVisibilityModel = {};
    for (const col of reportGridColumns) {
        model[col.field] = visibleColumns.includes(col.field);
    }
    return model;
}
