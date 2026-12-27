import { expect, jest, test } from '@jest/globals';
import { analyzeSnapshot, type AnalyzedExpenseItem } from '../src/services/expenseAggregator';
import { expensePeople } from '../src/services/expenseFilters';
import { applyHistoryFilters, historyDateRange, readHistoryFilters, type HistoryFilters } from '../src/services/expenseHistory';

jest.mock('../src/lib/storage', () => ({ AppStorage: {} }));
jest.mock('../src/features/trips/useTripStore', () => ({
  ...jest.requireActual<typeof import('../src/services/tripIdentity')>('../src/services/tripIdentity'),
}));

function roundTrip(filters: HistoryFilters) {
  const encoded = new URLSearchParams(filters).toString();
  const decoded: Record<string, string> = {};
  new URLSearchParams(encoded).forEach((value, key) => { decoded[key] = value; });
  return decoded;
}

test('View All retains the person, trip and every applied filter', () => {
  const applied: HistoryFilters = {
    tripId: 'first', personId: 'profile-0', category: 'Food', search: 'Pat & Sam',
    timeframe: 'month', payment: 'upi', payer: 'others', sort: 'amount_asc',
  };
  const route = roundTrip(applied);
  expect(readHistoryFilters(route)).toEqual(applied);
});

test('a cleared search stays empty and the old newest route maps to newest first', () => {
  expect(readHistoryFilters({ search: '', sort: 'newest' })).toEqual({
    tripId:'all', personId:'all', category:'all', search:'', sort:'date_desc',
    timeframe:'all', payment:'all', payer:'all',
  });
});

test('unrecognized options use visible defaults without dropping the ID restrictions', () => {
  expect(readHistoryFilters({
    personId:'missing', tripId:'trip', timeframe:'year', payment:'credit', payer:'someone', sort:'custom',
  })).toMatchObject({personId:'missing', tripId:'trip', timeframe:'all', payment:'all', payer:'all', sort:'date_desc'});
});

function row(day: number, hour = 12): AnalyzedExpenseItem {
  const dateObj = new Date(2026,2,day,hour);
  return {
    id: String(day), dateObj, dateStr: dateObj.toISOString(), trip_id:'trip', trip_name:'Goa',
    paid_by:'peer', payerName:'Pat', amount:10001, description:'Dinner', category:'Food',
    currency:'INR', payment_mode:'upi', isMyExpense:false, mySharePaise:7301,
    involvedMemberKeys:['peer'], involvedMemberNames:['pat'],
  };
}

test('the same local range is used for list, counts and sort at the start of a month',()=>{
  const now = new Date(2026,2,1,12);
  const items = [row(2,0),row(1,23),row(0),row(-5,0),row(-6,23)];
  function selected(timeframe:string) {
    return applyHistoryFilters(items,[],readHistoryFilters({timeframe,sort:'date_asc'}),now).map(e=>e.id);
  }
  expect(selected('today')).toEqual(['1']);
  expect(selected('week')).toEqual(['-5','0','1']);
  expect(selected('month')).toEqual(['1']);
  expect(selected('all')).toEqual(['-6','-5','0','1','2']);
  expect(items[0].id).toBe('2');
});

test.each([[2024,1,29],[2026,0,31],[2026,11,31]])('calendar month starts on the first, including leap years: %i-%i-%i',(y,m,day)=>{
  const range=historyDateRange('month',new Date(y,m,day,23,59));
  expect(range).toEqual({start:new Date(y,m,1),end:new Date(y,m+1,1)});
});

test.each([[2,11],[10,4]])('seven local dates survive a daylight saving change in month index %i',(month,day)=>{
  expect(historyDateRange('week',new Date(2026,month,day,15))).toEqual({
    start:new Date(2026,month,day-6), end:new Date(2026,month,day+1),
  });
});

test('a date without a time stays on its own calendar day',()=>{
  const trip={id:'trip',name:'Goa',created_by:'viewer',created_at:'2026-01-01'};
  const [expense]=analyzeSnapshot([trip],{trip:{
    members:[],expenses:[{
      id:'bill',trip_id:trip.id,amount:10001,paid_by:'peer',category:'Food',
      created_at:'2026-01-01T22:00:00Z',date:'2026-03-01',description:'Dinner',
    }],
  }});
  expect(expense.dateObj).toEqual(new Date(2026,2,1));
});

test('combined filters and exact paise search survive the Analyser to history handoff',()=>{
  const chosen = row(1);
  const others: AnalyzedExpenseItem[] = [
    {...chosen,id:'wrong-person',involvedMemberKeys:['unrelated']},
    {...chosen,id:'other-trip',trip_id:'other'},
    {...chosen,id:'other-mode',payment_mode:'cash'},
    {...chosen,id:'other-category',category:'Fuel'},
    {...chosen,id:'wrong-amount',amount:10011},
    {...chosen,id:'unresolved',mySharePaise:null},
    {...chosen,id:'mine',isMyExpense:true},
    row(0),row(2),
  ];
  const rows=[...others,chosen];
  const people=expensePeople([],{},[{id:'peer',name:'Pat',isRegistered:true}],rows);
  const filters: HistoryFilters = {
    tripId:'trip', personId:'peer', category:'Food', search:'100.01',
    timeframe:'month', payment:'upi', payer:'others', sort:'amount_asc',
  };
  const restored=readHistoryFilters(roundTrip(filters));
  for (const state of [filters,restored]) {
    expect(applyHistoryFilters(rows,people,state,new Date(2026,2,1,13))).toEqual([chosen]);
  }
});
