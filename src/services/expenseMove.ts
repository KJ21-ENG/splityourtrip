import { supabase } from '../lib/supabase';
import { AppStorage } from '../lib/storage';
import { accountEpoch } from '../lib/accountScope';
import type { Expense } from '../types/database';

export const moveIncompleteMessage =
  'Check both expense lists. If you retry, move the original bill to the same place with the same details. Avoid adding a new bill.';

// One account-scoped record per unfinished source. Persist every identifier
// before any insert so a retry after process death uses the same remote rows.
export interface ExpenseMove {
  ownerId: string;
  fromTripId: string;
  sourceId: string;
  sourceVersion: string;
  toTripId: string;
  request: string;
  id: string;
  token: string;
  payer: string;
  amount: number;
  description: string;
  splits: {id: string; memberId: string; shareAmount: number}[];
  cloud: boolean;
  stage: 'prepared' | 'saved' | 'sourceRemoved';
}

export const moveKey = (id:string) => '@splityourtrip_expense_move_' + id;
export const durable = {durable: true} as const;

export function expenseVersion(row: Expense) {
  return JSON.stringify([
    row.trip_id, row.id, row.created_by, row.paid_by, row.amount, row.description, row.category,
    row.notes, row.paid_to, row.split_type, row.payment_mode, row.upi_txn_id, row.date,
    (row.splits ?? []).map(s => [s.member_id || s.profile_id, s.amount ?? s.share_amount])
      .sort((a,b) => String(a[0]).localeCompare(String(b[0]))),
  ]);
}

export async function saveMove(plan: ExpenseMove, epoch: number) {
  if (epoch !== accountEpoch()) return false;
  const key = moveKey(plan.sourceId);
  const value = JSON.stringify(plan);
  await AppStorage.setItem(key, value, durable);
  if (epoch !== accountEpoch()) return false;
  const saved = await AppStorage.getItem(key, durable);
  return epoch === accountEpoch() && saved === value;
}

// Moving an expense is destructive. If either representation still reports a
// dispute, wait for the conflict to be resolved before retiring the original.
function blocked(row: Partial<Expense>) {
  return row.category === 'settlement' || row.is_paused || row.is_disputed ||
    row.status === 'paused' || row.status === 'disputed';
}

function matchesMoveData(plan: ExpenseMove, row: Expense) {
  if (row.id !== plan.id || row.trip_id !== plan.toTripId || row.created_by !== plan.ownerId ||
      row.amount !== plan.amount || row.paid_by !== plan.payer || row.description !== plan.description ||
      row.allocationIssue || blocked(row)) return false;
  let token = row.createToken;
  if (!token && row.merchant_name) {
    try { token = JSON.parse(row.merchant_name).create_token; } catch { return false; }
  }
  return token === plan.token && row.splits?.length === plan.splits.length &&
    plan.splits.every(s => row.splits?.some(r => r.id === s.id &&
      r.member_id === s.memberId && r.amount === s.shareAmount));
}

export function matchesMovedExpense(plan: ExpenseMove, row: Expense) {
  return (!plan.cloud || row.syncState === 'confirmed') && matchesMoveData(plan, row);
}

// A refresh can expose the inserted parent before its allocations were saved.
// Only the original operation may retry those exact embedded shares.
export function canResumeMoveSplits(plan: ExpenseMove, row: Expense) {
  return plan.cloud && plan.stage === 'prepared' && row.syncState === 'missingSplits' &&
    matchesMoveData(plan, row);
}

export async function cloudSourceMatches(plan: ExpenseMove, source: Expense, epoch: number) {
  const session = await supabase.auth.getSession();
  if (epoch !== accountEpoch() || session.data.session?.user.id !== plan.ownerId) return false;
  // Older installations only have merchant metadata for disputes. Reading
  // the row also picks up native dispute columns wherever they are present.
  const { data, error } = await supabase.from('expenses').select('*')
    .eq('id', plan.sourceId).eq('trip_id', plan.fromTripId).maybeSingle();
  if (epoch !== accountEpoch() || error || !data || data.amount !== source.amount ||
      data.description !== source.description || blocked(data)) return false;
  const meta = data.merchant_name?.trim().startsWith('{') ? JSON.parse(data.merchant_name) : {};
  return !blocked(meta) && (!meta.payer_id || meta.payer_id === source.paid_by);
}

// The schema cascades a parent deletion to its shares. Never remove shares
// first: a rejected parent delete would leave the original bill unallocated.
export async function removeMovedSource(plan: ExpenseMove, source: Expense, epoch: number) {
  const active = () => epoch === accountEpoch();
  const session = await supabase.auth.getSession();
  if (!active() || session.data.session?.user.id !== plan.ownerId) return false;
  const {data: target, error} = await supabase.from('expenses').select('*')
    .eq('id',plan.id).eq('trip_id',plan.toTripId).maybeSingle();
  if (!active() || error || !target || blocked(target) || target.created_by !== plan.ownerId ||
      target.amount !== plan.amount || target.description !== plan.description) return false;
  const meta = JSON.parse(target.merchant_name || '{}');
  if (blocked(meta) || meta.create_token !== plan.token || meta.payer_id !== plan.payer) return false;
  const result = await supabase.from('expense_splits').select('id,member_id,amount',{count:'exact'})
    .eq('expense_id',plan.id);
  const rows = result.data;
  if (!active() || result.error || !rows || result.count !== plan.splits.length ||
      rows.length !== result.count || !plan.splits.every(s => rows.some(r =>
        r.id === s.id && r.member_id === s.memberId && r.amount === s.shareAmount))) return false;
  if (!await cloudSourceMatches(plan, source, epoch)) return false;
  // Compare in the delete itself so an intervening amount or description edit wins.
  const deletion = await supabase.from('expenses').delete().eq('id',plan.sourceId)
    .eq('trip_id',plan.fromTripId).eq('amount',source.amount)
    .eq('description',source.description).select('id');
  return active() && !deletion.error && deletion.data?.length === 1 && deletion.data[0].id === plan.sourceId;
}
