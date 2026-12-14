import type { ShuffleMode, Track } from "../types";

type ShuffleTrack = Pick<Track, "artist" | "album" | "albumArtist" | "genre" | "discNo" | "trackNo" | "title">;
type Group = { key: string; ids: string[]; rank: number };

export function shuffleInPlace<T>(items: T[]): void {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [items[index], items[swap]] = [items[swap], items[index]];
  }
}

function metadataKey(value: string | null | undefined): string {
  return value?.trim().toLocaleLowerCase() ?? "";
}

function groupKey(mode: ShuffleMode, track: ShuffleTrack | undefined): string {
  if (mode === "genre-order") return metadataKey(track?.genre);
  if (mode === "album-order") {
    return JSON.stringify([metadataKey(track?.album), metadataKey(track?.albumArtist?.trim() || track?.artist)]);
  }
  return metadataKey(track?.artist);
}

export function shuffledOrder(
  source: readonly string[], current: string | null, mode: ShuffleMode,
  trackOf: (id: string) => ShuffleTrack | undefined,
): string[] {
  if (source.length === 0) return [];
  if (mode === "true-random-all") {
    const remaining = new Set(source);
    const order: string[] = [];
    if (current !== null) {
      order.push(current);
      remaining.delete(current);
    }
    while (remaining.size > 0) {
      const id = source[Math.floor(Math.random() * source.length)];
      order.push(id);
      remaining.delete(id);
    }
    return order;
  }
  if (mode === "true-random") {
    const order = Array.from({ length: source.length }, () => source[Math.floor(Math.random() * source.length)]);
    if (current !== null) order[0] = current;
    return order;
  }
  if (mode === "no-repeats") {
    const rest = source.filter((id) => id !== current);
    shuffleInPlace(rest);
    return current === null ? rest : [current, ...rest];
  }

  const groups = new Map<string, Group>();
  for (const id of source) {
    const key = groupKey(mode, trackOf(id));
    let group = groups.get(key);
    if (!group) {
      group = { key, ids: [], rank: Math.random() };
      groups.set(key, group);
    }
    group.ids.push(id);
  }

  if (mode === "artist-mix") {
    const currentKey = current === null ? null : groupKey(mode, trackOf(current));
    if (current !== null) {
      const currentGroup = groups.get(currentKey!);
      const index = currentGroup?.ids.indexOf(current) ?? -1;
      if (index >= 0) currentGroup!.ids.splice(index, 1);
    }
    const heap: Group[] = [];
    const greater = (a: Group, b: Group): boolean =>
      a.ids.length > b.ids.length || (a.ids.length === b.ids.length && a.rank > b.rank);
    const push = (group: Group): void => {
      if (!group.ids.length) return;
      heap.push(group);
      let index = heap.length - 1;
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2);
        if (!greater(heap[index], heap[parent])) break;
        [heap[index], heap[parent]] = [heap[parent], heap[index]];
        index = parent;
      }
    };
    const pop = (): Group | undefined => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length && last) {
        heap[0] = last;
        let index = 0;
        while (true) {
          const left = index * 2 + 1;
          const right = left + 1;
          let largest = index;
          if (left < heap.length && greater(heap[left], heap[largest])) largest = left;
          if (right < heap.length && greater(heap[right], heap[largest])) largest = right;
          if (largest === index) break;
          [heap[index], heap[largest]] = [heap[largest], heap[index]];
          index = largest;
        }
      }
      return top;
    };
    for (const group of groups.values()) {
      shuffleInPlace(group.ids);
      push(group);
    }
    const result = current === null ? [] : [current];
    let previous = currentKey;
    while (heap.length) {
      let group = pop()!;
      if (group.key === previous && heap.length) {
        const next = pop()!;
        push(group);
        group = next;
      }
      result.push(group.ids.pop()!);
      previous = group.key;
      push(group);
    }
    return result;
  }

  const orderedGroups = [...groups.values()];
  shuffleInPlace(orderedGroups);
  if (current !== null) {
    const index = orderedGroups.findIndex((group) => group.ids.includes(current));
    if (index > 0) orderedGroups.unshift(...orderedGroups.splice(index, 1));
  }
  if (mode === "album-order") {
    for (const group of orderedGroups) {
      group.ids.sort((left, right) => {
        const a = trackOf(left);
        const b = trackOf(right);
        if (!a || !b) return 0;
        return (a.discNo ?? 0) - (b.discNo ?? 0) ||
          (a.trackNo ?? 0) - (b.trackNo ?? 0) || a.title.localeCompare(b.title);
      });
    }
  }
  return orderedGroups.flatMap((group) => group.ids);
}
