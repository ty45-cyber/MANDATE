// Exact ADA <-> lovelace conversion for the dashboard.
//
// Mirrors off-chain/src/mandate/policy.ts (the canonical, tested implementation)
// so the browser bundle does not need to import the Node/Mesh backend stack.
// Keep the two in sync; backend unit tests cover the canonical version.

export class InvalidAmountError extends Error {}

/** Exact lovelace -> ADA decimal string ("1.5", "0.000001"). No floats. */
export function formatAda(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const abs = neg ? -lovelace : lovelace;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toString()}${frac ? `.${frac}` : ""}`;
}

/** Exact ADA decimal string -> lovelace. Rejects >6dp and non-numeric input. */
export function parseAdaToLovelace(text: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!m) throw new InvalidAmountError(`Not a valid ADA amount (max 6 decimals): ${text}`);
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}
