import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { activateAccount } from '../src/lib/accountScope';
import { deletedExpenseIdsSet, useTripStore, type Expense, type TripMember } from '../src/features/trips/useTripStore';

const mockMemory = new Map<string, string>();
jest.mock('react-native', () => ({ Platform: { OS: 'ios' }, Linking: {} }));
jest.mock('expo-location', () => ({}));
jest.mock('../src/lib/storage', () => ({ AppStorage: {
  getItem: async (key: string) => mockMemory.get(key) ?? null,
  removeItem: async (key: string) => { mockMemory.delete(key); },
  setItem: async (key: string, value: string) => { mockMemory.set(key, value); },
} }));
const mockDatabase = new Map<string, Record<string, string>[]>();
jest.mock('../src/lib/supabase', () => ({
  get isSupabaseConfigured() { return mockDatabase.size > 0; },
  supabase: {
    from(table: string) {
      const matches: ((row: Record<string, string>) => boolean)[] = [];
      let deleting = false;
      return {
        select() { return this; },
        delete() { deleting = true; return this; },
        eq(key: string, value: string) { matches.push(row => row[key] === value); return this; },
        in(key: string, ids: string[]) { matches.push(row => ids.includes(row[key])); return this; },
        ilike(key: string, pattern: string) {
          matches.push(row => row[key]?.includes(pattern.replace(/%/g, '')));
          return this;
        },
        then(resolve: (result: object) => void) {
          const rows = mockDatabase.get(table) ?? [];
          const data = rows.filter(row => matches.every(match => match(row)));
          if (deleting) mockDatabase.set(table, rows.filter(row => !data.includes(row)));
          resolve({ data, error: null });
        },
      };
    },
  },
}));
jest.mock('../src/features/auth/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'owner' } }) },
}));
jest.mock('../src/features/contacts/useContactsStore', () => ({}));
const mockPersist = jest.fn(async (): Promise<string | null> => null);
jest.mock('../src/services/imageUpload', () => ({ persistLocalAttachment: () => mockPersist() }));
jest.mock('../src/services/chatOutboxService', () => ({ chatOutbox: { onMessageSent: jest.fn() } }));
jest.mock('../src/services/pushNotificationService', () => ({ sendPushNotificationToMembers: async () => {} }));

const key = (trip: string) => '@splityourtrip_local_details_' + trip;
const cached = (trip: string) => JSON.parse(mockMemory.get(key(trip))!);
const source: Expense = {
  id: 'bill', trip_id: 'old', paid_by: 'old-me', description: 'Lunch',
  amount: 10001, category: 'Food', created_at: '2026-12-27',
};
const roster = (trip_id: string): TripMember[] => [
  { trip_id, id: trip_id + '-admin', role: 'admin', display_name: 'Bea', profile_id: 'other' },
  { trip_id, id: trip_id + '-me', role: 'member', display_name: 'Alex', profile_id: 'owner' },
];
const move = { fromTripId: 'old', toTripId: 'new', expenseId: source.id, userId: 'owner' };
const state = useTripStore.getState;
const initial = state();

beforeEach(() => {
  deletedExpenseIdsSet.clear();
  mockMemory.clear();
  mockDatabase.clear();
  mockMemory.set(key('old'), JSON.stringify({
    members: roster('old'), expenses: [source],
    messages: [{ id: 'card', expense_id: 'bill' }, { id: 'unrelated' }],
  }));
  mockMemory.set(key('new'), JSON.stringify({ members: roster('new'), expenses: [] }));
  useTripStore.setState({
    ...initial, trips: ['old', 'new'].map(id => ({ id, name: id, created_by: 'owner', created_at: '2026-12-27' })),
    members: roster('old'), expenses: [source], sendMessage: async () => true,
    fetchTrips: async () => {},
  }, true);
});

describe('moving a bill between isolated ledgers', () => {
  test('removes the source after the store switches to the destination', async () => {
    expect(await state().moveExpenseToTrip(move)).toBe(true);
    expect(cached('new').expenses).toHaveLength(1);
    expect(cached('new').expenses[0]).toMatchObject({ paid_by: 'new-me', amount: 10001 });
    expect(cached('old').expenses).toEqual([]);
    expect(cached('old').messages).toEqual([{ id: 'unrelated' }]);
    expect(cached('old').balances.map((row: {net_balance: number}) => row.net_balance)).toEqual([0, 0]);
    expect(state().balances.map(row => row.trip_id)).toEqual(['new', 'new']);
    expect(await state().moveExpenseToTrip(move)).toBe(false);
    expect(cached('new').expenses).toHaveLength(1);
  });

  test('will not guess the first payer for an unlinked account', async () => {
    mockMemory.set(key('new'), JSON.stringify({ members: roster('new').slice(0, 1), expenses: [] }));
    expect(await state().moveExpenseToTrip(move)).toBe(false);
    expect(cached('new').expenses).toEqual([]);
    expect(cached('old').expenses).toEqual([source]);
  });

  test('rejects an unrelated source before creating a copy', async () => {
    expect(await state().moveExpenseToTrip({ ...move, fromTripId: 'unrelated' })).toBe(false);
    expect(cached('new').expenses).toEqual([]);
  });

  test('uses the reviewed total, title, payer and exact split in one insert', async () => {
    useTripStore.setState({ members: roster('new'), expenses: [] });
    const edits = {
      amountPaise: 250005, description: 'Reviewed receipt', paidByMemberId: 'new-admin',
      paymentMode: 'cash' as const, splitType: 'custom' as const, participantMemberIds: ['new-me', 'new-admin'],
      customSplits: [{ memberId: 'new-me', shareAmount: 200000 }, { memberId: 'new-admin', shareAmount: 50005 }],
    };
    expect(await state().moveExpenseToTrip({ ...move, edits })).toBe(true);
    expect(cached('new').expenses).toHaveLength(1);
    expect(cached('new').expenses[0]).toMatchObject({
      amount: 250005, description: 'Reviewed receipt', paid_by: 'new-admin',
      splits: [{ member_id: 'new-me', amount: 200000 }, { member_id: 'new-admin', amount: 50005 }],
    });
    expect(cached('old').expenses).toHaveLength(0);
  });

  test('two taps create only one copy', async () => {
    const results = await Promise.all([state().moveExpenseToTrip(move), state().moveExpenseToTrip(move)]);
    expect(results.sort()).toEqual([false, true]);
    expect(cached('new').expenses).toHaveLength(1);
  });

  test('a missing destination write cannot remove the source', async () => {
    useTripStore.setState({ addExpense: async () => true });
    expect(await state().moveExpenseToTrip(move)).toBe(false);
    expect(cached('old').expenses).toEqual([source]);
    expect(deletedExpenseIdsSet.has('bill')).toBe(false);
  });

  test('a paused bill cannot silently become an active debt in a new trip', async () => {
    useTripStore.setState({ expenses: [{ ...source, is_disputed: true }] });
    expect(await state().moveExpenseToTrip(move)).toBe(false);
    expect(cached('new').expenses).toHaveLength(0);
  });
});

describe('settlements with matching amounts', () => {
  const payment = { ...source, category: 'settlement', description: 'Cash settlement' };
  const second = { ...payment, id: 'second' };
  const card = (id: string, expenseId?: string) => ({
    id, trip_id: 'old', sender_id: 'owner', created_at: '2026-12-27', type: 'payment_settlement' as const,
    payload: { type: 'payment_settlement', amountPaise: 10001, expenseId },
  });

  beforeEach(() => {
    const expenses = [payment, second];
    const messages = [card('first-card', 'bill'), card('second-card', 'second'), card('unlinked')];
    useTripStore.setState({ expenses, messages });
    mockMemory.set(key('old'), JSON.stringify({ members: roster('old'), expenses, messages }));
  });

  test('deleting one settlement retains both other cards in memory and storage', async () => {
    expect(await state().deleteExpense('old', 'bill')).toBe(true);
    const remaining = [card('second-card', 'second'), card('unlinked')];
    expect(state().messages).toEqual(remaining);
    expect(cached('old').messages).toEqual(remaining);
    expect(cached('old').expenses).toEqual([second]);
  });

  test('an unlinked card cannot undo a payment just by matching its amount', async () => {
    expect(await state().deleteTripMessage('old', 'unlinked')).toBe(true);
    expect(state().expenses).toEqual([payment, second]);
    expect(cached('old').expenses).toEqual([payment, second]);
  });

  test('a linked card undoes only its own settlement', async () => {
    expect(await state().deleteTripMessage('old', 'second-card')).toBe(true);
    expect(cached('old').expenses).toEqual([payment]);
    expect(state().messages.map(row => row.id)).toEqual(['first-card', 'unlinked']);
  });
});

describe('settlement identity and unrelated chat cards', () => {
  const message = (id: string, data: object, trip_id = 'old') => ({
    id, trip_id, sender_id: 'owner', created_at: '2026-12-27',
    message: 'Payment', content: JSON.stringify(data),
  });
  const payment = { ...source, category: 'settlement' };
  const payload = { type: 'payment_settlement', amountPaise: 10001, claimId: 'claim_1', status: 'accepted', expenseId: 'bill' };
  const keep = [
    message('different', { ...payload, expenseId: 'bill2', claimId: 'claim_12' }),
    message('copy', { ...payload, expenseId: 'bill2' }),
    message('note', { type: 'text', text: 'claim_1 and bill' }),
    message('foreign', payload, 'new'),
  ];
  const seed = (data: object) => {
    const messages = [message('target', data), ...keep];
    const expenses = [payment, { ...payment, id: 'bill2' }];
    mockMemory.set(key('old'), JSON.stringify({ messages, expenses, members: roster('old') }));
    useTripStore.setState({ messages, expenses });
  };

  test('a decoded card uses the exact claim, expense and trip IDs', async () => {
    seed(payload);
    expect(await state().deleteTripMessage('old', 'target')).toBe(true);
    expect(state().messages).toEqual(keep);
    expect(cached('old').messages).toEqual(keep);
    expect(cached('old').expenses.map((e: Expense) => e.id)).toEqual(['bill2']);
  });

  test('a formatted label does not hide the original JSON link when deleting the bill', async () => {
    seed(payload);
    expect(await state().deleteExpense('old', 'bill')).toBe(true);
    expect(state().messages).toEqual(keep);
    expect(cached('old').messages).toEqual(keep);
  });

  test.each([{ status: 'pending' }, { status: 'rejected' }, { tripId: 'new' }, { expense_id: 'bill2' }])(
    'does not undo a settlement using an unconfirmed or conflicting link %j', async change => {
      seed({ ...payload, ...change });
      await state().deleteTripMessage('old', 'target');
      expect(cached('old').expenses).toHaveLength(2);
      expect(state().messages).toEqual(keep);
    }
  );
});

test('simulated backend deletes only the exact payment and linked JSON cards within the same trip', async () => {
  const uuid = (digit: string) => '12345678-1234-4234-8234-' + digit.repeat(12);
  const trip = uuid('1');
  const expenseId = uuid('2');
  const payment = { ...source, trip_id: trip, id: expenseId, category: 'settlement' };
  useTripStore.setState({ expenses: [payment], members: roster(trip), messages: [] });
  const row = { trip_id: trip, amount: '10001', id: expenseId };
  const other = { ...row, id: uuid('3') };
  const foreign = { ...row, trip_id: uuid('9') };
  mockDatabase.set('settlement_payments', [row, other, foreign]);
  const linked = JSON.stringify({ type: 'payment_settlement', expense_id: expenseId, status: 'accepted' });
  for (const [table, column] of [['trip_messages', 'message'], ['messages', 'content']]) {
    mockDatabase.set(table, [
      { id: uuid('4'), trip_id: trip, [column]: linked },
      { id: uuid('5'), trip_id: trip, [column]: 'Reference ' + expenseId },
      { id: uuid('6'), trip_id: trip, [column]: JSON.stringify({ type: 'text', text: expenseId }) },
      { id: uuid('7'), trip_id: foreign.trip_id, [column]: linked },
    ]);
  }
  expect(await state().deleteExpense(trip, expenseId)).toBe(true);
  expect(mockDatabase.get('settlement_payments')).toEqual([other, foreign]);
  for (const table of ['trip_messages', 'messages']) {
    expect(mockDatabase.get(table)?.map(record => record.id)).toEqual([uuid('5'), uuid('6'), uuid('7')]);
  }
});

test('a payment proof upload refreshes the card and the local cache without changing the ledger link', async () => {
  const payload = { type: 'payment_settlement', expense_id: 'bill', amountPaise: 10001, status: 'accepted', mediaUrl: 'file:///private/receipt.png' };
  const card = { id: 'proof', trip_id: 'old', sender_id: 'owner', payload, content: JSON.stringify(payload), created_at: '2026-12-27' };
  const foreign = { ...card, trip_id: 'new' };
  useTripStore.setState({ messages: [card, foreign] });
  mockMemory.set(key('old'), JSON.stringify({ messages: [card] }));
  const remoteUrl = 'https://fixture.invalid/receipt.png';
  state().handleOutboxMessageDelivered(card.id, 'old', remoteUrl);
  await Promise.resolve();
  for (const updated of [state().messages[0], cached('old').messages[0]]) {
    expect(updated.payload).toMatchObject({ ...payload, mediaUrl: remoteUrl, screenshotUrl: remoteUrl });
    expect(updated.content).not.toContain('file:///');
    expect(updated.is_sent).toBe(true);
  }
  expect(state().messages[1]).toEqual(foreign);
});

test('a settlement waiting on its attachment cannot populate another account after a switch', async () => {
  activateAccount('owner');
  useTripStore.setState({ members: roster('old'), expenses: [source] });
  let complete!: (uri: string) => void;
  mockPersist.mockImplementationOnce(() => new Promise<string>(resolve => { complete = resolve; }));
  const saved = state().addExpense({
    tripId: 'old', paidByMemberId: 'old-me', amountPaise: 10001,
    category: 'settlement', description: 'Fixture', paymentMode: 'upi', userId: 'owner',
    splitType: 'equal', participantMemberIds: ['old-admin'], attachmentUrl: 'file:///private/proof.jpg',
  });
  activateAccount('other');
  useTripStore.setState({ members: roster('new'), expenses: [] });
  mockMemory.clear();
  complete('https://fixture.invalid/proof.jpg');
  expect(await saved).toBe(false);
  expect(state().expenses).toEqual([]);
  expect(mockMemory.get(key('old'))).toBeUndefined();
});
