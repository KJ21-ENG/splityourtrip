import type { FriendContact } from '../features/contacts/useContactsStore';
import type { TripMember } from '../types/database';

const digits = (s?: string | null) => s?.replace(/\D/g, '') || '';
// Local Indian formats are equivalent. Keep other country codes intact.
export const contactPhone = (s?: string | null) => digits(s).replace(/^(91|0)(?=\d{10}$)/, '');
type ContactRef = { id: string; profileId?: string | null; phoneNumber?: string | null; cleanPhone?: string };
type MemberRef = Pick<TripMember, 'id' | 'profile_id' | 'user_id' | 'phone_number'>;
const phoneOf = (c: ContactRef) => contactPhone(c.phoneNumber || c.cleanPhone);

export function includesContact(member: MemberRef, contact: ContactRef): boolean {
  if (member.profile_id && member.user_id && member.profile_id !== member.user_id) return false;
  const profile = member.profile_id || member.user_id;
  if (contact.profileId) return profile === contact.profileId;
  if (contact.id === member.id || contact.id === profile) return true;
  // A phone-book entry can refer to an existing member. Two known profiles
  // or two distinct guest IDs cannot establish that link through a phone.
  if (profile || (!contact.id.startsWith('device_') && !contact.id.startsWith('manual_'))) return false;
  const phone = phoneOf(contact);
  return !!phone && phone === contactPhone(member.phone_number);
}

export function contactForMember(contacts: FriendContact[], member: MemberRef) {
  if (member.profile_id && member.user_id && member.profile_id !== member.user_id) return;
  const profile = member.profile_id || member.user_id;
  return contacts.find(c => profile ? (c.profileId || c.id) === profile : !c.profileId && c.id === member.id);
}

export function searchContacts(friends: FriendContact[], device: FriendContact[], query: string, includeAllDevice = false) {
  const q = query.trim().toLowerCase();
  const phone = /^[+\d() .-]+$/.test(q) ? digits(q) : '';
  const matches = (c: FriendContact) => !q || c.name.toLowerCase().includes(q) ||
    (phone && digits(c.phoneNumber || c.cleanPhone).includes(phone));
  const known = new Map<string,FriendContact[]>();
  const found = new Map<string,FriendContact>();
  const add = (c: FriendContact) => {
    const id = c.profileId || c.id;
    if (id && !found.has(id)) found.set(id,c);
  };
  for (const c of friends) {
    const number = phoneOf(c);
    if (number) {
      const list = known.get(number) || [];
      list.push(c);
      known.set(number,list);
    }
    if (matches(c)) add(c);
  }
  if (q || includeAllDevice) {
    for (const c of device) {
      if (!matches(c)) continue;
      const existing = known.get(phoneOf(c));
      if (existing) existing.forEach(add);
      else add(c);
    }
  }
  return Array.from(found.values());
}

export function contactRows(friends: FriendContact[], device: FriendContact[], query: string, includeAllDevice = false) {
  return labelContactRows(searchContacts(friends, device, query, includeAllDevice));
}

export function expenseContacts(friends: FriendContact[]) {
  return contactRows(friends, [], '').sort((a,b) =>
    Math.abs(b.netBalancePaise || 0) - Math.abs(a.netBalancePaise || 0));
}

// Help distinguish identical rows without exposing profile IDs or modifying
// contact names. Balance sorting must not change which row carries each label.
export function labelContactRows(rows: FriendContact[]) {
  const groups = new Map<string, FriendContact[]>();
  for (const row of rows) {
    const key = row.name.trim().toLowerCase() + '|' + phoneOf(row);
    const group = groups.get(key) || [];
    group.push(row);
    groups.set(key,group);
  }
  const hints = new Map<FriendContact,string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a,b) => (a.profileId || a.id).localeCompare(b.profileId || b.id));
    group.forEach((row,i) => hints.set(row, [`Contact ${i+1} of ${group.length}`,row.phoneNumber].filter(Boolean).join(' · ')));
  }
  return rows.map(c => hints.has(c) ? { ...c, displayHint: hints.get(c) } : c);
}
