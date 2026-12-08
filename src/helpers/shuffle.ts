/**
 * Fisher-Yates shuffle — returns a NEW array, the input stays untouched.
 *
 * Callers use this deliberately to spread load/coverage across
 * equally-vetted candidates instead of always picking the same top item
 * (e.g. relay-pool suggestions and onboarding seeding must not herd every
 * user onto the same two relays — user decision 2026-12-07).
 */
export function shuffle<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const swapped = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = swapped;
  }
  return copy;
}
