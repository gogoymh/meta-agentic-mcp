function bigrams(text: string): Map<string, number> {
  const norm = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const out = new Map<string, number>();
  for (let i = 0; i < norm.length - 1; i++) {
    const g = norm.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/** Sørensen–Dice similarity of two names, ignoring case and separators (0..1). */
export function nameSimilarity(a: string, b: string): number {
  const ga = bigrams(a);
  const gb = bigrams(b);
  let shared = 0;
  let total = 0;
  for (const n of ga.values()) total += n;
  for (const n of gb.values()) total += n;
  for (const [g, n] of ga) shared += Math.min(n, gb.get(g) ?? 0);
  return total === 0 ? 0 : (2 * shared) / total;
}

export function closestNames(name: string, candidates: string[], limit = 5): string[] {
  return candidates
    .map((c) => ({ c, score: nameSimilarity(name, c) }))
    .filter((x) => x.score >= 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.c);
}
