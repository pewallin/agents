// Permission cards and a resting pointer: nothing a card offers lands under a pointer that has not
// moved, and nothing is chosen by one. A card that goes keeps its place while the pointer is over
// the cards, and a choice answers to the pointer only once it has moved since the card took its
// place.

export interface PointerAt { x: number; y: number }

/** Counts the pointer's real moves. A layout that moves under it makes the browser send moves and
 *  enters of its own, at the place the pointer already was. */
export class PointerMoves {
  count = 0;
  private last: PointerAt | null = null;

  /** Whether the pointer is somewhere else than it was. A finger that comes down (`landed`) came
   *  from nowhere: it always moved. */
  note(at: PointerAt, landed = false): boolean {
    const moved = landed || (this.last !== null && (this.last.x !== at.x || this.last.y !== at.y));
    this.last = at;
    if (moved) this.count += 1;
    return moved;
  }
}

/** A card's place in the list: an open request, or the space one left (`held`, its height). A card
 *  that came into such a space keeps at least its height (`room`). */
export interface AskPlace { id: string; held?: number; room?: number }

/** The places after the open requests changed. A request that went leaves a space of its height
 *  while `holds`, else nothing. A new request comes last, or into a space above the one the pointer
 *  rests in (`resting`, the request answered there), so it is in sight and not under the pointer. */
export function askPlaces(
  places: readonly AskPlace[], open: readonly string[], holds: boolean, heights: ReadonlyMap<string, number>, resting: string | null = null,
): AskPlace[] {
  const known = new Set(places.map((place) => place.id));
  const next: AskPlace[] = [];
  for (const place of places) {
    if (open.includes(place.id)) next.push(holds ? place : { id: place.id });
    else if (place.held !== undefined) { if (holds) next.push(place); }
    else if (holds && heights.has(place.id)) next.push({ id: place.id, held: heights.get(place.id) });
  }
  for (const id of open) {
    if (known.has(id)) continue;
    const at = next.findIndex((place) => place.id === resting);
    const space = next.findIndex((place, index) => place.held !== undefined && index < at);
    if (space >= 0) next[space] = { id, room: next[space].held };
    else next.push({ id });
  }
  return samePlaces(places, next) ? (places as AskPlace[]) : next;
}

function samePlaces(a: readonly AskPlace[], b: readonly AskPlace[]): boolean {
  return a.length === b.length && a.every((place, index) => place.id === b[index].id && place.held === b[index].held && place.room === b[index].room);
}
