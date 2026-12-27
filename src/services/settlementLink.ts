import type { Expense, TripMessage } from '../types/database';

type Card = Partial<TripMessage>;
type Payload = Record<string, unknown>;

export function messageData(card: Card): Payload {
  // Reloaded messages may carry a display label in message and the JSON in content.
  for (const raw of [card.payload, card.content, card.message]) {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw !== 'string' || !raw.trimStart().startsWith('{')) continue;
    try {
      const data = JSON.parse(raw);
      if (data && typeof data === 'object') return data;
    } catch {}
  }
  return {};
}

function paymentType(type: unknown) {
  return type === 'payment_claim' || type === 'payment_settlement';
}

function paymentExpenseId(card: Card, data: Payload, tripId: string): string | undefined {
  if (!paymentType(data.type ?? card.type)) return;
  if (data.status != null && data.status !== 'accepted') return;
  if ([card.trip_id, data.tripId, data.trip_id].some(id => id != null && id !== tripId)) return;
  const ids = [card.expense_id, data.expenseId, data.expense_id].filter(id => id != null);
  const first = ids[0];
  if (typeof first === 'string' && first && ids.every(id => id === first)) return first;
}

// An amount, claim number or mention of an ID in free text cannot identify a ledger row.
export function linkedSettlement(card: Card, tripId: string, expenses: readonly Expense[]) {
  const id = paymentExpenseId(card, messageData(card), tripId);
  return id ? expenses.find(row => row.trip_id === tripId && row.id === id && row.category === 'settlement') : undefined;
}

export function referencesExpense(card: Card, tripId: string, expenseId: string): boolean {
  if (card.trip_id && card.trip_id !== tripId) return false;
  const data = messageData(card);
  if (paymentType(card.type) || paymentType(data.type)) {
    return paymentExpenseId(card, data, tripId) === expenseId;
  }
  const embedded = data.expense_data as { id?: unknown } | undefined;
  return card.id === expenseId || card.id === 'group_exp_' + expenseId || card.id === 'shared_exp_' + expenseId ||
    card.expense_id === expenseId || card.expense_data?.id === expenseId || data.expenseId === expenseId ||
    data.expense_id === expenseId || embedded?.id === expenseId;
}

// Replace every historical proof field so an uploaded claim cannot leak a
// device path or lose the settlement ID, status or amount during a retry.
export function uploadedPaymentProof(data: Payload, url: string) {
  if (!paymentType(data.type) && data.type !== 'payment_request') return;
  const updated = { ...data, mediaUrl: url, screenshotUrl: url, is_sent: true };
  for (const key of ['media_url', 'screenshot_url'] as const) {
    if (key in data) Object.assign(updated, { [key]: url });
  }
  return updated;
}
