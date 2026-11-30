// A leading = + - @ (or its full-width form), tab or line break makes spreadsheets read the
// cell as a formula.
const FORMULA_START = /^[=+\-@\t\r\n＝＋－＠]/;

// RFC 4180 cell: quoted when it holds a comma, quote or line break, quotes doubled. Text that
// would open as a formula is prefixed with an apostrophe so the sheet shows it as typed.
export function csvCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
