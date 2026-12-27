export type CreationSheet = 'new-trip' | 'new-contact' | null;

// Both deep links resolve to the same picker. Only consume each route once,
// even if loading contacts or trips rerenders it after the sheet is dismissed.
export function creationRoute(focused:boolean, previous:string|null, action?:string, tripId?:string, tripName?:string) {
  const key=JSON.stringify([action,tripId,tripName]);
  const sheet:CreationSheet=action==='new-trip'||action==='new-contact'?action:null;
  return {key,sheet,handle:focused&&previous!==key};
}
