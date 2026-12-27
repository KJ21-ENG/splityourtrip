import { supabase } from '../lib/supabase';
import { AppStorage } from '../lib/storage';
import type { Expense, ExpenseSplit, TripMember } from '../types/database';
import { uploadExpenseAttachment } from './imageUpload';
import { durable } from './expenseMove';
import { referencesExpense } from './settlementLink';

// Edits and deletions of bills the server already has. Each one is saved here,
// under the signed-in account, before it is applied on screen, and stays until
// the server has it or a newer change by another member makes it obsolete.
const KEY = '@splityourtrip_expense_changes';

export interface ExpenseChange {
  id: string;
  kind: 'edit' | 'delete';
  tripId: string;
  expenseId: string;
  description: string;
  amount: number;
  // The bill as the owner last saw it from the server.
  base: ExpenseState;
  // Edits sent earlier. A lost reply can leave any of them on the server.
  editIds: string[];
  // Set only while the original insert was never confirmed.
  createToken?: string;
  fields?: Record<string, unknown>;
  shares?: Record<string, unknown>[];
  localFile?: string;
  card?: { id: string; payload: string };
  messageIds?: string[];
  settlement?: boolean;
}

// changed, missing and refused mean the server's version stands.
export type ChangeOutcome = 'synced' | 'waiting' | 'changed' | 'missing' | 'refused';

export function expenseState(row: Expense) {
  return {
    ledger: JSON.stringify([
      Number(row.amount), row.description, row.category || 'General', row.paid_by,
      row.split_type || 'equal', row.payment_mode || 'upi', row.location || null,
      (row.splits ?? []).map(s => [s.member_id || s.profile_id, Number(s.amount ?? s.share_amount)])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ]),
    notes: row.notes || null,
    paidTo: row.paid_to || null,
    paused: !!row.is_paused,
  };
}
type ExpenseState = ReturnType<typeof expenseState>;

// Old rows may lack notes on the server while the phone still has them.
const sameBill = (base: ExpenseState, now: ExpenseState) => base.ledger === now.ledger &&
  (!now.notes || now.notes === base.notes) && (!now.paidTo || now.paidTo === base.paidTo);

type Changes = Record<string, ExpenseChange>;
export async function readChanges(): Promise<Changes> {
  const raw = await AppStorage.getItem(KEY, durable);
  return raw ? JSON.parse(raw) : {};
}
let writing: Promise<unknown> = Promise.resolve();
function writeChanges(apply: (all: Changes) => void) {
  const next = writing.then(async () => {
    const all = await readChanges();
    apply(all);
    await AppStorage.setItem(KEY, JSON.stringify(all), durable);
  });
  writing = next.catch(() => {});
  return next;
}
export const saveChange = (change: ExpenseChange) => writeChanges(all => { all[change.expenseId] = change; });
// A newer change to the same bill must not be dropped with the one just sent.
export const dropChange = (expenseId: string, id?: string) => writeChanges(all => {
  if (!id || all[expenseId]?.id === id) delete all[expenseId];
});
export const isChangeWaiting = async (expenseId: string) =>
  readChanges().then(all => !!all[expenseId], () => false);

// Only a rejection by the database is final. Everything else can be retried.
class Refused extends Error {}
function check(error: { message: string; code?: string } | null) {
  if (!error) return;
  if (/^(22|23|42)/.test(error.code ?? '')) throw new Refused(error.message);
  throw Error(error.message);
}

// Best effort: a card without its bill is hidden by every reader.
export async function removeExpenseCards(tripId: string, expenseId: string, known: string[],
  settlement: boolean, active: () => boolean) {
  // Inspect candidate JSON before deletion. A text search alone can
  // also match an unrelated note or a reference in another card.
  for (const [table, column] of [['trip_messages', 'message'], ['messages', 'content']] as const) {
    const ids = new Set(known);
    try {
      const { data } = await supabase.from(table).select('id,' + column)
        .eq('trip_id', tripId).ilike(column, '%' + expenseId + '%');
      for (const row of (data ?? []) as unknown as Parameters<typeof referencesExpense>[0][]) {
        if (row.id && referencesExpense(row, tripId, expenseId)) ids.add(row.id);
      }
    } catch {}
    if (ids.size && active()) await supabase.from(table).delete().eq('trip_id', tripId).in('id', Array.from(ids));
  }
  // New settlement rows share their expense UUID. Legacy records with
  // unrelated IDs cannot safely be identified by their amount.
  if (settlement && active()) {
    await supabase.from('settlement_payments').delete().eq('trip_id', tripId).eq('id', expenseId);
  }
}

const disputeKeys = ['status', 'is_paused', 'is_disputed', 'dispute_reason', 'disputed_by', 'disputed_by_name',
  'disputed_at', 'disputed_amount_paise', 'disputed_date'] as const;

// `direct` is the owner acting on this screen right now. A replay happens later,
// so it first proves that nobody else changed the bill in between.
export async function sendChange(change: ExpenseChange, options: {
  direct: boolean;
  members: TripMember[];
  normalize: (rows: Expense[], members: TripMember[]) => Expense[];
  active: () => boolean;
}): Promise<ChangeOutcome> {
  const { tripId, expenseId } = change;
  const guard = () => { if (!options.active()) throw Error('Account changed'); };
  const read = async () => {
    const { data, error } = await supabase.from('expenses').select('*')
      .eq('id', expenseId).eq('trip_id', tripId);
    guard();
    check(error);
    return data?.[0] as Expense | undefined;
  };
  try {
    let current: Expense | undefined;
    if (!options.direct) {
      const row = await read();
      if (row) {
        const { data, error } = await supabase.from('expense_splits').select('*').eq('expense_id', expenseId);
        guard();
        check(error);
        current = options.normalize([{ ...row, splits: (data ?? []) as ExpenseSplit[] }], options.members)[0];
        const meta = row.merchant_name?.trim().startsWith('{') ? JSON.parse(row.merchant_name) : {};
        const mine = change.editIds.includes(meta.edit_id) ||
          (!!change.createToken && change.createToken === meta.create_token);
        const now = expenseState(current);
        if (!mine && !sameBill(change.base, now)) return 'changed';
        if (change.kind === 'delete' && now.paused && !change.base.paused) return 'changed';
      } else if (change.kind === 'edit') return 'missing';
    }

    if (change.kind === 'delete') {
      if (options.direct || current) {
        // The schema removes the shares with their bill. Deleting them first
        // would leave an unallocated bill if the second call failed.
        let request = supabase.from('expenses').delete().eq('id', expenseId).eq('trip_id', tripId);
        if (current) request = request.eq('amount', current.amount).eq('description', current.description);
        const { data, error } = await request.select('id');
        guard();
        check(error);
        if (!data?.length && await read()) return 'refused';
      }
      await removeExpenseCards(tripId, expenseId, change.messageIds ?? [], !!change.settlement, options.active)
        .catch(() => {});
      return 'synced';
    }

    const fields = { ...change.fields };
    if (current) {
      // An edit never settles or opens a dispute.
      const merchant = JSON.parse(String(fields.merchant_name));
      for (const key of disputeKeys) merchant[key] = current[key];
      fields.merchant_name = JSON.stringify(merchant);
      if (change.localFile) {
        const url = await uploadExpenseAttachment(tripId, expenseId, change.localFile);
        guard();
        if (url?.startsWith('http')) fields.attachment_url = fields.screenshot_path = url;
        // Never blank the photo other members can still open.
        else for (const key of Object.keys(fields)) if (/^(attachment_|screenshot_)/.test(key)) delete fields[key];
      }
    }
    let request = supabase.from('expenses').update(fields).eq('id', expenseId).eq('trip_id', tripId);
    // Compare in the write itself so an edit made since the read wins.
    if (current) request = request.eq('amount', current.amount).eq('description', current.description);
    const { data, error } = await request.select('id');
    guard();
    check(error);
    if (!data?.length) return await read() ? 'refused' : 'missing';

    // The shares have fixed IDs, so repeating this after a lost reply is safe.
    const cleared = await supabase.from('expense_splits').delete().eq('expense_id', expenseId);
    guard();
    check(cleared.error);
    const added = await supabase.from('expense_splits').insert(change.shares ?? []);
    guard();
    check(added.error);

    if (change.card) {
      for (const [table, column] of [['trip_messages', 'message'], ['messages', 'content']] as const) {
        await supabase.from(table).update({ [column]: change.card.payload }).eq('id', change.card.id);
      }
    }
    return 'synced';
  } catch (error) {
    return error instanceof Refused ? 'refused' : 'waiting';
  }
}
