// Food search shared by GET /api/search and the web app's search page, so the
// dropdown and the results page rank the same records the same way.
// Pure functions with no Worker imports. Case-insensitive, accent-insensitive,
// matches word prefixes and parts of words, and tolerates small typos
// ("piza", "biriyani", "panner").

export function normalize(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Optimal-string-alignment edit distance (insert, delete, substitute, swap neighbours), capped. */
export function editDistance(a: string, b: string, cap = 3): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > cap) return cap + 1;
  }
  return d[a.length]![b.length]!;
}

/** How a single query word matches a single text word: 4 equal, 3 prefix, 2 inside, 1 typo, 0 none. */
function wordScore(q: string, w: string): number {
  if (w === q) return 4;
  if (w.startsWith(q)) return 3;
  if (q.length >= 3 && w.includes(q)) return 2;
  if (q.length >= 4) {
    const allowed = q.length >= 7 ? 2 : 1;
    // compare with the whole word and with a prefix of the same length ("piza" ~ "pizz|a")
    const best = Math.min(editDistance(q, w, allowed), editDistance(q, w.slice(0, q.length), allowed));
    if (best <= allowed) return 1;
  }
  return 0;
}

/**
 * Score (0..1) for a query against a text. Every query word has to match some
 * word of the text; the average quality decides the score. 0 = no match.
 */
export function matchScore(query: string, text: string): number {
  const qs = normalize(query).split(' ').filter(Boolean);
  if (!qs.length) return 0;
  const norm = normalize(text);
  const ws = norm.split(' ').filter(Boolean);
  if (!ws.length) return 0;
  let total = 0;
  for (const q of qs) {
    let best = 0;
    for (const w of ws) best = Math.max(best, wordScore(q, w));
    // a query word may span two text words ("chickentikka", "pavbhaji")
    if (!best && q.length >= 5 && norm.replace(/ /g, '').includes(q)) best = 2;
    if (!best) return 0;
    total += best;
  }
  let score = total / (qs.length * 4);
  if (norm.startsWith(normalize(query))) score = Math.min(1, score + 0.15);
  return score;
}

export interface SearchableRestaurant {
  id: string;
  name: string;
  cuisines: string[];
  categories: string[];
}
export interface SearchableItem {
  restaurant_id: string;
  name: string;
  category: string;
  section?: string | null;
  is_available?: boolean;
}
export interface SearchableCategory {
  slug: string;
  name: string;
}

/**
 * Rank restaurants, dishes and categories for a query. Restaurants keep their
 * input order on ties (the caller passes them nearest first); dishes from
 * restaurants that are not in `restaurants` are ignored.
 */
export function searchRecords<R extends SearchableRestaurant, I extends SearchableItem, C extends SearchableCategory>(
  data: { restaurants: R[]; items: I[]; categories: C[] },
  query: string,
): { restaurants: R[]; items: I[]; categories: C[] } {
  if (!normalize(query)) return { restaurants: [], items: [], categories: [] };
  const catName = new Map(data.categories.map((c) => [c.slug, c.name]));
  const order = new Map(data.restaurants.map((r, i) => [r.id, i]));
  const byId = new Map(data.restaurants.map((r) => [r.id, r]));
  // Typo matches fill in only when nothing matches properly: "spice" finds
  // Spice Route, not also "Slice Republic".
  const rank = <T>(rows: { row: T; score: number; tie: number }[]) => {
    const best = Math.max(0, ...rows.map((x) => x.score));
    const floor = best >= 0.5 ? 0.26 : 0;
    return rows
      .filter((x) => x.score > floor)
      .sort((a, b) => b.score - a.score || a.tie - b.tie)
      .map((x) => x.row);
  };

  const categories = rank(
    data.categories.map((c, i) => ({
      row: c,
      score: Math.max(matchScore(query, c.name), matchScore(query, c.slug)),
      tie: i,
    })),
  );
  const restaurants = rank(
    data.restaurants.map((r, i) => ({
      row: r,
      score: Math.max(
        matchScore(query, r.name),
        0.8 * Math.max(0, ...r.cuisines.map((c) => matchScore(query, c))),
        0.7 * Math.max(0, ...r.categories.map((c) => matchScore(query, catName.get(c) ?? c))),
      ),
      tie: i,
    })),
  );
  const items = rank(
    data.items
      .filter((i) => byId.has(i.restaurant_id))
      .map((i, n) => {
        const r = byId.get(i.restaurant_id)!;
        const score = Math.max(
          matchScore(query, i.name),
          0.7 * matchScore(query, catName.get(i.category) ?? i.category),
          0.6 * matchScore(query, i.section ?? ''),
          0.45 * matchScore(query, r.name),
          0.4 * Math.max(0, ...r.cuisines.map((c) => matchScore(query, c))),
        );
        // available dishes first, then nearer restaurants, then menu order
        return { row: i, score, tie: (i.is_available === false ? 1e6 : 0) + order.get(i.restaurant_id)! * 1000 + n };
      }),
  );
  return { restaurants, items, categories };
}
