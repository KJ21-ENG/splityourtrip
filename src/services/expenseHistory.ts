import { filterByPerson, type PersonFilterItem } from './expenseFilters';
import type { AnalyzedExpenseItem, SortOptionId } from './expenseAggregator';

export type TimeframeFilter = 'all' | 'today' | 'week' | 'month';
export type PaymentFilter = 'all' | 'upi' | 'cash' | 'other';
export type PayerFilter = 'all' | 'me' | 'others';

export type HistoryFilters = {
  tripId: string;
  personId: string;
  category: string;
  search: string;
  timeframe: TimeframeFilter;
  payment: PaymentFilter;
  payer: PayerFilter;
  sort: SortOptionId;
};

export type HistoryParams = Partial<Record<keyof HistoryFilters, string>>;

export function readHistoryFilters(params: HistoryParams): HistoryFilters {
  const { timeframe, payment, payer, sort } = params;
  return {
    tripId: params.tripId || 'all',
    personId: params.personId || 'all',
    search: typeof params.search === 'string' ? params.search : '',
    category: typeof params.category === 'string' && params.category ? params.category : 'all',
    timeframe: timeframe === 'today' || timeframe === 'week' || timeframe === 'month' ? timeframe : 'all',
    payment: payment === 'cash' || payment === 'upi' || payment === 'other' ? payment : 'all',
    payer: payer === 'me' || payer === 'others' ? payer : 'all',
    sort: sort === 'amount_asc' || sort === 'amount_desc' || sort === 'date_asc' || sort === 'name_asc'
      ? sort : 'date_desc',
  };
}

// Use local calendar boundaries, including today. Subtracting multiples of
// 24 hours gives the wrong start date near midnight and daylight saving changes.
export function historyDateRange(timeframe: TimeframeFilter, now: Date) {
  if (timeframe === 'all') return null;
  const y = now.getFullYear(), m = now.getMonth(), day = now.getDate();
  const first = timeframe === 'month' ? 1 : timeframe === 'week' ? day - 6 : day;
  return { start: new Date(y, m, first), end: new Date(y, m, day + 1) };
}

export function applyHistoryFilters(
  expenses: AnalyzedExpenseItem[], people: PersonFilterItem[], filters: HistoryFilters, now = new Date()
) {
  const { tripId, personId, search, category, payment, payer, sort, timeframe } = filters;
  const period = historyDateRange(timeframe, now);
  const query = search.trim().toLowerCase();
  const rows = filterByPerson(expenses, people, personId).filter(exp => {
    if (tripId !== 'all' && exp.trip_id !== tripId) return false;
    if (period && !(exp.dateObj >= period.start && exp.dateObj < period.end)) return false;
    if (category !== 'all' && exp.category.toLowerCase() !== category.toLowerCase()) return false;
    if (payment === 'other') {
      if (exp.payment_mode === 'upi' || exp.payment_mode === 'cash') return false;
    } else if (payment !== 'all' && exp.payment_mode !== payment) return false;
    if (payer !== 'all' && (exp.mySharePaise === null || exp.isMyExpense !== (payer === 'me'))) return false;
    if (!query) return true;
    const digits = String(exp.amount).padStart(3, '0');
    const decimal = digits.slice(0, -2) + '.' + digits.slice(-2);
    return [exp.description, exp.trip_name, exp.payerName, exp.category, ...(exp.involvedMemberNames ?? [])]
      .some(field => field?.toLowerCase().includes(query)) ||
      decimal.replace(/\.?0+$/, '').includes(query) || (query.includes('.') && decimal.includes(query));
  });
  return rows.sort((a, b) => {
    switch (sort) {
      case 'date_asc': return a.dateObj.getTime() - b.dateObj.getTime();
      case 'amount_desc': return b.amount - a.amount;
      case 'amount_asc': return a.amount - b.amount;
      case 'name_asc': return a.description.localeCompare(b.description);
      default: return b.dateObj.getTime() - a.dateObj.getTime();
    }
  });
}
