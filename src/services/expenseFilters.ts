import type { FriendContact } from '../features/contacts/useContactsStore';
import type { Trip } from '../types/database';
import { expenseRoster, VIEWER_KEY, type AnalyzedExpenseItem, type ExpenseSnapshot } from './expenseAggregator';
import { ledgerKind } from './tripIdentity';

export interface PersonFilterItem {
  id: string;
  name: string;
  label: string;
  aliases: string[];
  isCurrentUser: boolean;
  phone?: string | null;
  tripIds: string[];
  tripNames: string[];
  expenseCount: number;
  avatarUrl?: string | null;
  isFriend: boolean;
}

// Disambiguate only the displayed labels. Sorting by spending must never swap
// two labels, and the stored trip and contact names remain untouched.
function labels<T extends {id: string; name: string}>(items: T[]) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = item.name.trim().toLowerCase();
    const group = groups.get(name) ?? [];
    group.push(item);
    groups.set(name, group);
  }
  const result = new Map<string, string>();
  for (const group of groups.values()) {
    group.sort((a, b) => a.id.localeCompare(b.id));
    group.forEach(({id,name}, i) => result.set(id, group.length === 1 ? name : `${name} · ${i + 1} of ${group.length}`));
  }
  return result;
}

export function expenseTripOptions(trips: Trip[]) {
  // All activity includes direct splits. The trip selector continues to
  // offer personal, group and trip ledgers only.
  const options = [...new Map(trips.filter(t => t?.id).map(t => [t.id, t])).values()]
    .filter(t => ledgerKind(t) !== 'friend_split')
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const names = labels(options);
  return options.map(t => ({ ...t, label: names.get(t.id) || t.name }));
}

export function expensePeople(
  trips: Trip[], data: ExpenseSnapshot, contacts: FriendContact[], expenses: AnalyzedExpenseItem[],
  userId?: string, phone?: string, selectedTripId = 'all'
): PersonFilterItem[] {
  const people = new Map<string, PersonFilterItem>();
  const aliases = new Map<string, PersonFilterItem | null>();
  function add(id: string, name: string, number?: string | null, avatar?: string | null): PersonFilterItem {
    const person: PersonFilterItem = people.get(id) ?? {
      id, name, label: name, phone: number, avatarUrl: avatar, isCurrentUser: id === VIEWER_KEY,
      tripIds: [], tripNames: [], expenseCount: 0, isFriend: false, aliases: [],
    };
    people.set(id, person);
    return person;
  }
  function alias(person: PersonFilterItem, id?: string) {
    if (!id || id === person.id) return;
    aliases.set(id, aliases.has(id) && aliases.get(id) !== person ? null : person);
  }
  const unique = new Map(trips.map(t => [t.id, t]));
  for (const t of unique.values()) {
    const members = (data[t.id]?.members ?? []).filter(m => m.trip_id === t.id);
    const roster = expenseRoster(members, userId, phone);
    for (const m of members) {
      const id = roster.key(m);
      const person = add(id, id === VIEWER_KEY ? 'You' : m.display_name?.trim() || 'Member', m.phone_number, m.avatar_url);
      alias(person, m.id);
      if (id === VIEWER_KEY) alias(person, userId);
      if (!person.tripIds.includes(t.id)) {
        person.tripIds.push(t.id);
        person.tripNames.push(t.name);
      }
    }
  }
  for (const c of contacts) {
    const id = c.profileId || c.id;
    if (!id || id === userId || c.id === userId || !c.name?.trim()) continue;
    const existing = people.get(id) || aliases.get(id);
    const person = existing || add(id, c.name.trim(), c.phoneNumber, c.avatarUrl);
    if (person.isCurrentUser) continue;
    alias(person, c.id);
    person.isFriend = true;
    person.avatarUrl ||= c.avatarUrl;
    person.phone ||= c.phoneNumber;
  }
  for (const [id, person] of aliases) {
    if (person && !people.has(id)) person.aliases.push(id);
  }
  for (const exp of expenses) {
    if (selectedTripId !== 'all' && selectedTripId !== exp.trip_id) continue;
    for (const id of new Set(exp.involvedMemberKeys)) {
      const person = people.get(id);
      if (person) person.expenseCount++;
    }
  }
  const list = Array.from(people.values());
  const names = labels(list);
  for (const person of list) person.label = names.get(person.id) || person.name;
  return list.filter(p => selectedTripId === 'all' || p.isFriend || p.tripIds.includes(selectedTripId))
    .sort((a, b) => Number(b.isCurrentUser) - Number(a.isCurrentUser) ||
      b.expenseCount - a.expenseCount || Number(b.isFriend) - Number(a.isFriend) ||
      a.label.localeCompare(b.label));
}

export function selectedExpensePerson(people: PersonFilterItem[], id: string) {
  return people.find(p => p.id === id || p.aliases.includes(id));
}

export function filterByPerson(items: AnalyzedExpenseItem[], people: PersonFilterItem[], id: string) {
  if (id === 'all') return items;
  const person = selectedExpensePerson(people, id);
  if (!person) return [];
  return items.filter(exp => exp.involvedMemberKeys?.includes(person.id));
}

export function expensePersonAmounts(exp: AnalyzedExpenseItem, personId: string) {
  if (exp.allocationIssue) return null;
  return {
    paidPaise: exp.payerKey === personId ? exp.amount : 0,
    sharePaise: exp.participantShares?.find(s => s.personId === personId)?.amountPaise ?? 0,
  };
}
