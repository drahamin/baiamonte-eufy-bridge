type ParentInventoryRow = {
  readonly name: string;
  readonly perHome: boolean;
};

/** Summarize only the names attached to the exact, in-scope parent serial. */
export function checkGuestS380ParentName(
  rows: readonly ParentInventoryRow[],
  expectedName: string,
): "matched" | "mismatched" | "conflicting" | "unverified" {
  const normalize = (name: string): string => name.trim().toLowerCase();
  const names = new Set(rows.map(row => normalize(row.name)).filter(Boolean));
  if (names.size > 1) return "conflicting";

  const expected = normalize(expectedName);
  const perHomeName = rows.find(row => row.perHome && normalize(row.name))?.name;
  if (!expected || !perHomeName) return "unverified";
  return normalize(perHomeName) === expected ? "matched" : "mismatched";
}
