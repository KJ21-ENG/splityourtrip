import { AppStorage } from '../lib/storage';
import {
  useTripStore,
  normalizeExpensesForTrip,
  findMyMember,
  normalizePhone,
  computeBalances,
} from '../features/trips/useTripStore';
import { ledgerKind } from './tripIdentity';
import { Expense, Trip, TripMember } from '../types/database';

export interface AnalyzedExpenseItem {
  id: string;
  trip_id: string;
  trip_name: string;
  amount: number;
  description: string;
  category: string;
  payment_mode: string;
  dateStr: string;
  dateObj: Date;
  paid_by: string;
  payerName: string;
  isMyExpense: boolean;
  currency: string;
  // null means membership is unresolved. Zero is a known share.
  mySharePaise: number | null;
  allocationIssue?: Expense['allocationIssue'];
  syncState?: Expense['syncState'];
  splits?: any[];
  payerKey?: string;
  participantShares?: { personId: string; amountPaise: number }[];
  involvedMemberKeys?: string[];
  involvedMemberNames?: string[];
}

export const CATEGORY_ICONS: Record<string, { icon: any; color: string; bg: string }> = {
  Food: { icon: 'fast-food', color: '#F59E0B', bg: '#FEF3C7' },
  Stay: { icon: 'bed', color: '#6366F1', bg: '#EEF2FF' },
  Fuel: { icon: 'car', color: '#EF4444', bg: '#FEE2E2' },
  Tickets: { icon: 'ticket', color: '#8B5CF6', bg: '#F3E8FF' },
  Groceries: { icon: 'cart', color: '#10B981', bg: '#ECFDF5' },
  General: { icon: 'pricetag', color: '#3B82F6', bg: '#EFF6FF' },
  Shopping: { icon: 'bag-handle', color: '#EC4899', bg: '#FCE7F3' },
  Entertainment: { icon: 'film', color: '#F97316', bg: '#FFEDD5' },
};

export const SORT_OPTIONS = [
  { id: 'date_desc', label: 'Newest First', icon: 'calendar-outline' },
  { id: 'date_asc', label: 'Oldest First', icon: 'hourglass-outline' },
  { id: 'amount_desc', label: 'Amount: High to Low', icon: 'arrow-down-outline' },
  { id: 'amount_asc', label: 'Amount: Low to High', icon: 'arrow-up-outline' },
  { id: 'name_asc', label: 'Title: A to Z', icon: 'text-outline' },
] as const;

export type SortOptionId = (typeof SORT_OPTIONS)[number]['id'];

export type ExpenseSnapshot = Record<string, { members: TripMember[]; expenses: Expense[] }>;

export async function readExpenseSnapshot(trips: Pick<Trip, 'id'>[]) {
  const data: ExpenseSnapshot = {};
  let complete = true;
  await Promise.all([...new Set(trips.map(t => t.id))].map(async id => {
    let saved: { members?: TripMember[]; expenses?: Expense[] } = {};
    try {
      const raw = await AppStorage.getItem(`@splityourtrip_local_details_${id}`);
      if (raw) saved = JSON.parse(raw) || {};
    } catch {}
    // A saved empty list is authoritative after the last bill was deleted.
    // The active trip store may still hold a previous view of that bill.
    if (!Array.isArray(saved.members) || !Array.isArray(saved.expenses)) complete = false;
    const members = Array.isArray(saved.members) ? saved.members :
      useTripStore.getState().members.filter(m => m.trip_id === id);
    const expenses = Array.isArray(saved.expenses) ? saved.expenses :
      useTripStore.getState().expenses.filter(e => e.trip_id === id);
    data[id] = { members, expenses: normalizeExpensesForTrip(expenses, members) };
  }));
  return { data, complete };
}

export function analyzeSnapshot(trips: Trip[], data: ExpenseSnapshot, userId?: string,
  phone?: string, currency = 'INR') {
  const unique = new Map(trips.map(t => [t.id, t]));
  return [...unique.values()].flatMap(t => data[t.id] ?
    analyzeTripExpenses(t, data[t.id].members, data[t.id].expenses, userId, phone, currency) : []);
}

export async function fetchAllTripsExpenses(
  userId?: string,
  currentUserPhone?: string,
  userCurrency = 'INR'
): Promise<AnalyzedExpenseItem[]> {
  const trips = useTripStore.getState().trips;
  const { data } = await readExpenseSnapshot(trips);
  return analyzeSnapshot(trips, data, userId, currentUserPhone, userCurrency);
}

// The store also supports an anonymous offline guest. Reporting must wait for
// the viewer's identity instead of attributing the guest admin's transactions.
export function resolveExpenseViewer(members: TripMember[], userId?: string, phone?: string) {
  if (userId) {
    const linked = members.filter(m => m.profile_id === userId || m.user_id === userId);
    if (linked.length) {
      if (linked.length !== 1 || (linked[0].profile_id && linked[0].user_id &&
          linked[0].profile_id !== linked[0].user_id)) return undefined;
      return findMyMember(linked, userId, null);
    }
  }
  const number = normalizePhone(phone);
  if (!number) return undefined;
  const matches = members.filter(m => normalizePhone(m.phone_number) === number);
  if (matches.length !== 1 || (userId && (matches[0].profile_id || matches[0].user_id))) return undefined;
  return findMyMember(matches, userId, phone);
}

export const VIEWER_KEY = '__current_user__';

// Alias resolution is local to a ledger. Never use a label or a shared number
// to combine two different people, even when they paid the same amount.
export function expenseRoster(members: TripMember[], userId?: string, phone?: string) {
  const viewer = resolveExpenseViewer(members, userId, phone);
  const aliases = new Map<string, TripMember | null>();
  for (const m of members) {
    const keys = m.profile_id && m.user_id && m.profile_id !== m.user_id
      ? [m.id] : [m.id, m.profile_id, m.user_id];
    for (const id of keys) {
      if (id) aliases.set(id, aliases.has(id) && aliases.get(id) !== m ? null : m);
    }
  }
  const resolve = (id?: string | null) => id ? aliases.get(id) ?? undefined : undefined;
  const key = (m: TripMember) => {
    if (m === viewer) return VIEWER_KEY;
    const profileId = m.profile_id || m.user_id;
    return profileId && resolve(profileId) === m ? profileId : m.id;
  };
  return { viewer, resolve, key };
}

export function analyzeTripExpenses(
  t: Pick<Trip, 'id' | 'name' | 'currency'>,
  tMembers: TripMember[],
  normalizedExps: Expense[],
  userId?: string,
  currentUserPhone?: string,
  userCurrency = 'INR'
): AnalyzedExpenseItem[] {
  const items: AnalyzedExpenseItem[] = [];
  const roster = expenseRoster(tMembers.filter(m => m.trip_id === t.id), userId, currentUserPhone);

  for (const exp of normalizedExps) {
    if (exp.trip_id !== t.id) continue;
    const rawDate = exp.date || exp.expense_date || exp.created_at || new Date().toISOString();
    // A calendar-only expense date represents the local day, not UTC midnight.
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawDate);
    const dObj = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(rawDate);
    const validDateObj = isNaN(dObj.getTime()) ? new Date() : dObj;

    const pMember = roster.resolve(exp.paid_by);
    const payerKey = pMember ? roster.key(pMember) : undefined;
    const payer = exp.payerName || pMember?.display_name || 'Member';
    const payerName = !roster.viewer && payer.trim().toLowerCase() === 'you' ? 'Member' : payer;
    const involvedMemberKeys = new Set<string>();
    const involvedMemberNames = new Set<string>();
    const shares = new Map<string, number>();
    let allocationIssue = exp.allocationIssue;
    if (payerKey) involvedMemberKeys.add(payerKey);
    if (payerName) involvedMemberNames.add(payerName.toLowerCase());

    for (const split of exp.splits || []) {
      const byMember = roster.resolve(split.member_id);
      const byProfile = roster.resolve(split.profile_id);
      const member = byMember || byProfile;
      if (!member || (byMember && byProfile && byMember !== byProfile)) {
        allocationIssue ??= 'participants';
        continue;
      }
      const personId = roster.key(member);
      involvedMemberKeys.add(personId);
      const name = member.display_name?.trim().toLowerCase();
      if (name && name !== 'you') involvedMemberNames.add(name);
      const amount = split.amount ?? split.share_amount;
      if (amount == null || !Number.isSafeInteger(amount) || amount < 0 || shares.has(personId)) {
        allocationIssue ??= 'participants';
        continue;
      }
      shares.set(personId, amount);
    }
    if (involvedMemberKeys.has(VIEWER_KEY)) involvedMemberNames.add('you');
    const isMyExpense = !allocationIssue && payerKey === VIEWER_KEY;
    const mySharePaise = roster.viewer && !allocationIssue ? shares.get(VIEWER_KEY) ?? 0 : null;

    items.push({
      id: exp.id || `${t.id}-${Math.random()}`,
      trip_id: t.id,
      trip_name: t.name,
      amount: Number(exp.amount) || 0,
      description: exp.description || 'Expense',
      category: exp.category || 'General',
      payment_mode: exp.payment_mode || 'other',
      dateStr: rawDate,
      dateObj: validDateObj,
      paid_by: exp.paid_by,
      payerName,
      isMyExpense,
      currency: t.currency || userCurrency,
      mySharePaise,
      allocationIssue,
      payerKey,
      participantShares: Array.from(shares, ([personId, amountPaise]) => ({ personId, amountPaise })),
      syncState: exp.syncState,
      splits: exp.splits || [],
      involvedMemberKeys: Array.from(involvedMemberKeys),
      involvedMemberNames: Array.from(involvedMemberNames),
    });
  }
  return items;
}

export interface DirectoryBalanceSummary {
  byTripNetPaise: Record<string, number>;
  toGetPaise: number;
  toGivePaise: number;
  netPaise: number;
}

/**
 * Combines 1-on-1 friend summary totals with per-group/trip balances from the local snapshot.
 * Keeps integer Paise units and ignores friend_split/personal ledgers in snapshot summation to prevent double-counting.
 */
export function computeDirectorySummary(
  trips: Pick<Trip, 'id' | 'name' | 'trip_type'>[],
  data: ExpenseSnapshot,
  friendsSummary?: { totalOwedToYouPaise?: number; totalYouOwePaise?: number } | null,
  userId?: string,
  phone?: string
): DirectoryBalanceSummary {
  const byTripNetPaise: Record<string, number> = {};
  let toGetPaise = Math.max(0, Math.round(friendsSummary?.totalOwedToYouPaise || 0));
  let toGivePaise = Math.max(0, Math.round(friendsSummary?.totalYouOwePaise || 0));

  const seenIds = new Set<string>();
  for (const t of trips) {
    if (!t?.id || seenIds.has(t.id)) continue;
    seenIds.add(t.id);

    const kind = ledgerKind(t);
    if (kind !== 'group' && kind !== 'trip') continue;

    const entry = data[t.id];
    if (!entry || !entry.members.length || !entry.expenses.length) continue;

    const myMember = resolveExpenseViewer(entry.members, userId, phone);
    if (!myMember) continue;

    const balances = computeBalances(t.id, entry.members, entry.expenses);
    const myRow = balances.find(b => b.member_id === myMember.id);
    const net = Math.round(myRow?.net_balance || 0);
    if (net === 0) continue;

    byTripNetPaise[t.id] = net;
    if (net > 0) {
      toGetPaise += net;
    } else {
      toGivePaise += Math.abs(net);
    }
  }

  return {
    byTripNetPaise,
    toGetPaise,
    toGivePaise,
    netPaise: toGetPaise - toGivePaise,
  };
}
