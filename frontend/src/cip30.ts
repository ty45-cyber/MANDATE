// Minimal CIP-30 wallet connection for the dashboard (no MeshJS in the
// browser bundle). Supports enable/getNetworkId/getChangeAddress, which is
// all the read-only owner display needs; owner *administration* happens via
// the CLI with the owner's own wallet tooling (see README).

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function bech32Polymod(values: number[]): number {
  let chk = 1;
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  for (const v of values) {
    const b = chk >> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk = (chk ^ GEN[i]) >>> 0;
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  return [
    ...[...hrp].map((c) => c.charCodeAt(0) >> 5),
    0,
    ...[...hrp].map((c) => c.charCodeAt(0) & 31),
  ];
}

function convertBits(data: number[], from: number, to: number): number[] {
  let acc = 0;
  let bits = 0;
  const ret: number[] = [];
  const maxv = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (bits > 0) ret.push((acc << (to - bits)) & maxv);
  return ret;
}

/** Bech32-encode raw address bytes (BIP-173). Verified against Mesh wallets. */
export function addressBytesToBech32(bytes: Uint8Array): string {
  const hrp = (bytes[0] & 0x0f) === 1 ? "addr" : "addr_test";
  const data = convertBits([...bytes], 8, 5);
  const polymod =
    bech32Polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [...Array(6)].map((_, i) => (polymod >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...checksum].map((d) => CHARSET[d]).join("");
}

interface Cip30Api {
  getNetworkId(): Promise<number>;
  getChangeAddress(): Promise<string>;
}

export function detectedWallets(): string[] {
  if (typeof window === "undefined") return [];
  const cardano =
    (window as unknown as { cardano?: Record<string, unknown> }).cardano ?? {};
  return Object.keys(cardano).filter((k) => k !== "apiVersion");
}

export async function connectCip30(name: string): Promise<{ networkId: number; address: string }> {
  const provider = (
    window as unknown as {
      cardano?: Record<string, { enable(): Promise<Cip30Api> }>;
    }
  ).cardano?.[name];
  if (!provider) throw new Error(`Wallet "${name}" is not available in this browser.`);
  const api = await provider.enable();
  const [networkId, hex] = await Promise.all([api.getNetworkId(), api.getChangeAddress()]);
  const bytes = Uint8Array.from(hex.match(/.{2}/g)?.map((b) => parseInt(b, 16)) ?? []);
  return { networkId, address: addressBytesToBech32(bytes) };
}
