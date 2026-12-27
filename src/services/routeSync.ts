import type {TripRouteStop} from '../types/database';

export type RouteChange =
  | { append: TripRouteStop }
  | { base: TripRouteStop[]; replace: TripRouteStop[] };

type Snapshot = {route_stops: TripRouteStop[] | null; updated_at: string};
export type RouteBackend = {
  // Only a missing schema extension selects local-only mode.
  read: () => Promise<Snapshot | undefined>;
  write: (version: string, stops: TripRouteStop[]) => Promise<boolean>;
};

export function resolveRoute(remote?: TripRouteStop[] | null, cached?: TripRouteStop[], local?: TripRouteStop[] | null) {
  if (Array.isArray(remote)) return remote;
  return cached ?? local ?? [];
}

function sameRoute(a: TripRouteStop[], b: TripRouteStop[]) {
  // JSONB can change object key order. Stop order, however, matters.
  const key = (s: TripRouteStop) => JSON.stringify(s, Object.keys(s).sort());
  return a.length === b.length && a.every((stop,i) => key(stop) === key(b[i]));
}

export async function syncRoute(change: RouteChange, local: TripRouteStop[], backend?: RouteBackend) {
  for (let attempt=0; attempt<3; attempt++) {
    const remote = await backend?.read();
    if (remote && (!remote.updated_at || (remote.route_stops !== null && !Array.isArray(remote.route_stops)))) {
      throw new Error('Invalid route snapshot');
    }
    const current = remote ? remote.route_stops ?? [] : local;
    let next: TripRouteStop[];
    if ('append' in change) {
      // A retry of the same chat message must not duplicate the stop.
      if (current.some(stop => stop.id === change.append.id)) return current;
      next = [...current, {...change.append, order: current.length}];
    } else {
      if (sameRoute(current, change.replace)) return current;
      if (!sameRoute(current, change.base)) throw new Error('Route changed. Refresh before editing.');
      next = change.replace;
    }
    if (!remote || !backend || await backend.write(remote.updated_at, next)) return next;
  }
  throw new Error('Could not confirm the route update');
}
