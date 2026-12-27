import { expect, jest, test } from '@jest/globals';
import type { Expense, Trip, TripMember } from '../src/types/database';
import type { FriendContact } from '../src/features/contacts/useContactsStore';
import { analyzeSnapshot, type ExpenseSnapshot, VIEWER_KEY } from '../src/services/expenseAggregator';
import {
  expensePeople, expensePersonAmounts, expenseTripOptions, filterByPerson, selectedExpensePerson,
} from '../src/services/expenseFilters';

jest.mock('../src/lib/storage', () => ({ AppStorage: {} }));
jest.mock('../src/features/trips/useTripStore', () => ({
  ...jest.requireActual<typeof import('../src/services/tripIdentity')>('../src/services/tripIdentity'),
}));

const trip = (id: string, trip_type: Trip['trip_type'] = 'trip', name = 'Goa'): Trip => ({
  id, name, trip_type, created_at: '2026-12-27', created_by: 'viewer',
});
const first = trip('first'), second = trip('second');
const contact = (id: string): FriendContact => ({
  id, profileId: id, name: 'Pat', isRegistered: true, phoneNumber: '8000000000',
});
const member = (trip_id: string, id: string, profile_id?: string): TripMember => ({
  trip_id, id, profile_id, display_name: 'Pat', phone_number: '8000000000', role: 'member',
});
function fixture(t: Trip, i: number, profile?: string) {
  const me = member(t.id, 'viewer-' + i, 'viewer');
  const pat = member(t.id, 'member-' + i, profile);
  const id = 'expense-' + i;
  const bill: Expense = {
    trip_id: t.id, id, description: 'Dinner', created_at: t.created_at,
    category: 'Food', payerName: 'Pat', paid_by: pat.id, amount: 10001 + i,
    splits: [
      { id: 'p-' + i, expense_id: id, member_id: pat.id, amount: 2700 + i },
      { id: 'v-' + i, expense_id: id, member_id: me.id, amount: 7301 },
    ],
  };
  return { members: [me, pat], expenses: [bill] };
}

function report(data: ExpenseSnapshot, contacts: FriendContact[] = [], selectedTripId = 'all') {
  const trips = [first, second];
  const rows = analyzeSnapshot(trips, data, 'viewer');
  const people = expensePeople(trips, data, contacts, rows, 'viewer', undefined, selectedTripId);
  return { rows, people, select: (id: string) => filterByPerson(rows, people, id) };
}

test('two identically named trip IDs remain selectable while duplicate IDs count once', () => {
  const options = expenseTripOptions([first, second, first]);
  expect(options.map(t => t.id)).toEqual(['first', 'second']);
  expect(new Set(options.map(t => t.label)).size).toBe(2);
  expect(options.every(t => t.name === 'Goa')).toBe(true);
  const data = { first: fixture(first, 0), second: fixture(second, 1) };
  expect(analyzeSnapshot([first, second, first], data, 'viewer')).toHaveLength(2);
  expect(analyzeSnapshot([options[1]], data, 'viewer').map(e => e.id)).toEqual(['expense-1']);
});

test('explicit ledger type wins and all activity retains personal and direct splits', () => {
  const group = trip('group','group','Split with Pat');
  const direct = trip('direct','friend_split');
  const personal = trip('personal','personal');
  const legacy = trip('legacy','friend_split','Split with Pat');
  delete legacy.trip_type;
  const trips = [group, direct, personal, legacy];
  expect(expenseTripOptions(trips).map(t=>t.id)).toEqual(['group','personal']);
  const data = Object.fromEntries(trips.map((t,i)=>[t.id,fixture(t,i,'profile')]));
  expect(analyzeSnapshot(trips, data, 'viewer').map(e=>e.trip_id)).toEqual(trips.map(t=>t.id));
});

test('two Pats and an independent contact with the same phone retain separate counts and shares', () => {
  const data = { first: fixture(first,0,'pat-a'), second: fixture(second,1,'pat-b') };
  const {select,people} = report(data, [contact('independent')]);
  expect(people.map(p=>[p.id,p.expenseCount])).toEqual([
    [VIEWER_KEY,2], ['pat-a',1], ['pat-b',1], ['independent',0],
  ]);
  expect(select('pat-a').map(e=>e.id)).toEqual(['expense-0']);
  expect(expensePersonAmounts(select('pat-a')[0],'pat-a')).toEqual({paidPaise:10001,sharePaise:2700});
  expect(select('pat-b').map(e=>e.id)).toEqual(['expense-1']);
  expect(select('independent')).toEqual([]);
  expect(select('Pat')).toEqual([]);
  expect(select('stale-id')).toEqual([]);
  expect(select('viewer')).toHaveLength(2);
});

test('a profile, user ID, per-trip member IDs and manual contact alias select one person', () => {
  const a = fixture(first,0,'shared'), b = fixture(second,1);
  b.members[1].user_id = 'shared';
  b.expenses[0].paid_by = 'shared';
  b.expenses[0].splits![0].profile_id = 'shared';
  const {people, select} = report({first:a,second:b}, [{...contact('shared'),id:'manual-1'}]);
  expect(people).toHaveLength(2);
  for (const id of ['shared','member-0','member-1','manual-1']) {
    expect(selectedExpensePerson(people,id)).toMatchObject({id:'shared',expenseCount:2,isFriend:true});
    expect(select(id)).toHaveLength(2);
  }
  expect(expensePersonAmounts(select('shared')[1],'shared')).toEqual({paidPaise:10002,sharePaise:2701});
});

test('guests without a linked account stay separate, including when a contact name matches', () => {
  const data = { first: fixture(first,0), second: fixture(second,1) };
  const {people,select} = report(data,[contact('other')]);
  expect(select('member-0')).toHaveLength(1);
  expect(select('member-1')).toHaveLength(1);
  expect(select('other')).toEqual([]);
  expect(people.find(p=>p.id==='member-0')?.isFriend).toBe(false);
  const scoped = report(data,[contact('other')],first.id);
  expect(scoped.people.find(p=>p.id==='member-0')?.label).toBe(people.find(p=>p.id==='member-0')?.label);
  expect(scoped.people.find(p=>p.id==='member-1')).toBeUndefined();
});

test('same bill, same name, different payer and participant, no estimated share', () => {
  const a = fixture(first,0,'pat-a');
  a.members.push(member(first.id,'participant','pat-b'));
  a.expenses[0].splits![0].member_id = 'participant';
  const {rows,select} = report({first:a});
  expect(select('pat-a')).toHaveLength(1);
  expect(select('pat-b')).toHaveLength(1);
  expect(expensePersonAmounts(rows[0],'pat-a')).toEqual({paidPaise:10001,sharePaise:0});
  expect(expensePersonAmounts(rows[0],'pat-b')).toEqual({paidPaise:0,sharePaise:2700});
  expect(expensePersonAmounts(rows[0],VIEWER_KEY)).toEqual({paidPaise:0,sharePaise:7301});
});

test('conflicting participant aliases never assign another person’s share', () => {
  const a = fixture(first,0,'pat-a');
  a.members.push(member(first.id,'other','pat-b'));
  a.expenses[0].splits![0].profile_id = 'pat-b';
  const {rows,select} = report({first:a});
  expect(rows[0].allocationIssue).toBe('participants');
  expect(expensePersonAmounts(rows[0],'pat-a')).toBeNull();
  expect(select('pat-b')).toEqual([]);
});

test('a shared phone never turns another linked profile into the viewer', () => {
  const a = fixture(first,0,'pat-a');
  a.members[0].phone_number = undefined;
  const rows = analyzeSnapshot([first],{first:a},'outsider','8000000000');
  expect(rows[0]).toMatchObject({isMyExpense:false,mySharePaise:null});
  expect(rows[0].involvedMemberKeys).not.toContain(VIEWER_KEY);
});
