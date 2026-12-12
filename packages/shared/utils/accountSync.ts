import { Account } from '../types';

// Pairing compares the accounts on this device ("here", the phone that drives the
// pairing) with those on the other device ("there", the extension). Missing keys are
// filled in on both sides without asking; everything else is decided by the user.

export const KEY_FIELDS = ['postingKey', 'activeKey', 'memoKey'] as const;
export type KeyField = typeof KEY_FIELDS[number];

export type OnlyOneSideChoice = 'copy' | 'remove';
export type ConflictChoice = 'here' | 'there' | 'keep';

export interface KeyConflict {
    id: string;
    name: string;
    chain: Account['chain'];
    field: KeyField;
}

export interface SyncDiff {
    onlyHere: Account[];
    onlyThere: Account[];
    conflicts: KeyConflict[];
    // Keys that one side lacks and the other has; they are copied automatically.
    keysToComplete: number;
}

export interface SyncDecisions {
    onlyHere: Record<string, OnlyOneSideChoice>;
    onlyThere: Record<string, OnlyOneSideChoice>;
    conflicts: Record<string, ConflictChoice>;
}

export interface AccountRef {
    name: string;
    chain: Account['chain'];
}

export interface SyncSummary {
    addedHere: number;
    removedHere: number;
    addedThere: number;
    removedThere: number;
    keysCompleted: number;
    keysReplaced: number;
}

export interface SyncPlan {
    // The full account list this device should keep.
    here: Account[];
    // Changes for the other device: accounts to add or update, and accounts to delete.
    thereUpsert: Account[];
    thereRemove: AccountRef[];
    summary: SyncSummary;
}

export const accountId = (account: AccountRef) => `${account.chain}:${account.name.toLowerCase()}`;
export const conflictId = (id: string, field: KeyField) => `${id}#${field}`;

const indexById = (accounts: Account[]) => new Map(accounts.map((account) => [accountId(account), account]));

export function diffAccounts(here: Account[], there: Account[]): SyncDiff {
    const hereById = indexById(here);
    const thereById = indexById(there);
    const diff: SyncDiff = { onlyHere: [], onlyThere: [], conflicts: [], keysToComplete: 0 };

    for (const [id, account] of hereById) {
        const other = thereById.get(id);
        if (!other) {
            diff.onlyHere.push(account);
            continue;
        }
        for (const field of KEY_FIELDS) {
            const mine = account[field];
            const theirs = other[field];
            if (mine && theirs && mine !== theirs) {
                diff.conflicts.push({ id: conflictId(id, field), name: account.name, chain: account.chain, field });
            } else if (Boolean(mine) !== Boolean(theirs)) {
                diff.keysToComplete += 1;
            }
        }
    }
    for (const [id, account] of thereById) {
        if (!hereById.has(id)) diff.onlyThere.push(account);
    }
    return diff;
}

export const isInSync = (diff: SyncDiff) =>
    diff.onlyHere.length === 0 && diff.onlyThere.length === 0 && diff.conflicts.length === 0 && diff.keysToComplete === 0;

// defaultDecisions copies whatever is missing and leaves differing keys unchanged.
export function defaultDecisions(diff: SyncDiff): SyncDecisions {
    return {
        onlyHere: Object.fromEntries(diff.onlyHere.map((account) => [accountId(account), 'copy' as const])),
        onlyThere: Object.fromEntries(diff.onlyThere.map((account) => [accountId(account), 'copy' as const])),
        conflicts: Object.fromEntries(diff.conflicts.map((conflict) => [conflict.id, 'keep' as const]))
    };
}

// buildSyncPlan applies the user's decisions and returns what each device must do.
export function buildSyncPlan(here: Account[], there: Account[], decisions: SyncDecisions): SyncPlan {
    const thereById = indexById(there);
    const summary: SyncSummary = { addedHere: 0, removedHere: 0, addedThere: 0, removedThere: 0, keysCompleted: 0, keysReplaced: 0 };
    const nextHere: Account[] = [];
    const thereUpsert: Account[] = [];
    const thereRemove: AccountRef[] = [];

    for (const account of here) {
        const id = accountId(account);
        const other = thereById.get(id);

        if (!other) {
            if (decisions.onlyHere[id] === 'remove') {
                summary.removedHere += 1;
                continue;
            }
            nextHere.push(account);
            thereUpsert.push(account);
            summary.addedThere += 1;
            continue;
        }

        const mine: Account = { ...account };
        const theirs: Account = { ...other };
        let mineChanged = false;
        let theirsChanged = false;
        for (const field of KEY_FIELDS) {
            const a = account[field];
            const b = other[field];
            if (a === b) continue;
            if (!a || !b) {
                // One side lacks the key: both end up with it.
                const value = a || b;
                if (!a) { mine[field] = value; mineChanged = true; }
                if (!b) { theirs[field] = value; theirsChanged = true; }
                summary.keysCompleted += 1;
                continue;
            }
            const choice = decisions.conflicts[conflictId(id, field)] || 'keep';
            if (choice === 'here') { theirs[field] = a; theirsChanged = true; summary.keysReplaced += 1; }
            if (choice === 'there') { mine[field] = b; mineChanged = true; summary.keysReplaced += 1; }
        }
        nextHere.push(mineChanged ? mine : account);
        if (theirsChanged) thereUpsert.push(theirs);
    }

    for (const account of there) {
        const id = accountId(account);
        if (here.some((candidate) => accountId(candidate) === id)) continue;
        if (decisions.onlyThere[id] === 'remove') {
            thereRemove.push({ name: account.name, chain: account.chain });
            summary.removedThere += 1;
            continue;
        }
        nextHere.push(account);
        summary.addedHere += 1;
    }

    return { here: nextHere, thereUpsert, thereRemove, summary };
}

// applyRemoteChanges is run by the other device on its own list: it replaces or adds
// the accounts in upsert, keeping its cached balances, and deletes those in remove.
export function applyRemoteChanges(accounts: Account[], upsert: Account[], remove: AccountRef[]): Account[] {
    const removeIds = new Set(remove.map(accountId));
    const result = accounts.filter((account) => !removeIds.has(accountId(account)));
    for (const incoming of upsert) {
        const index = result.findIndex((account) => accountId(account) === accountId(incoming));
        if (index === -1) {
            result.push(incoming);
        } else {
            const current = result[index];
            result[index] = {
                ...current,
                postingKey: incoming.postingKey ?? current.postingKey,
                activeKey: incoming.activeKey ?? current.activeKey,
                memoKey: incoming.memoKey ?? current.memoKey
            };
        }
    }
    return result;
}
