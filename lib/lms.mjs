// The owner's post-quantum key: LMS signatures from RFC 8554 with LMS_SHA256_M32_H10 and
// LMOTS_SHA256_N32_W4. The same scheme is verified in contracts/Lms.sol.
import { sha256 } from "@noble/hashes/sha2.js";

export const LEAVES = 1024;
const CHAINS = 67, CODE = "lasso-owner-key-1-";
const utf8 = (s) => new TextEncoder().encode(s);
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const bytes = (h) => Uint8Array.from(h.replace(/^0x/, "").match(/../g) ?? [], (x) => parseInt(x, 16));
const u32 = (n) => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);
const u16 = (n) => Uint8Array.of(n >>> 8, n);
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

/** A fresh backup code. It is random and has no link to the wallet key. */
export function newCode() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  return CODE + hex(secret) + hex(sha256(secret)).slice(0, 8);
}
/** Returns the 32 secret bytes, or null when the code is mistyped or is something else. */
export function readCode(text) {
  const t = text.trim().toLowerCase();
  if (!t.startsWith(CODE) || !/^[0-9a-f]{72}$/.test(t.slice(CODE.length))) return null;
  const secret = bytes(t.slice(CODE.length, CODE.length + 64));
  return hex(sha256(secret)).slice(0, 8) === t.slice(-8) ? secret : null;
}

/** One hash of chain i on leaf q. Position 255 derives the chain start (RFC Appendix A). */
function step(id, q) {
  const b = new Uint8Array(55);
  b.set(id); b.set(u32(q), 16);
  return (i, j, value) => { b[20] = i >> 8; b[21] = i; b[22] = j; b.set(value, 23); return sha256(b); };
}
function leafNode(id, seed, q) {
  const h = step(id, q), ends = [];
  for (let i = 0; i < CHAINS; i++) {
    let v = h(i, 255, seed);
    for (let j = 0; j < 15; j++) v = h(i, j, v);
    ends.push(v);
  }
  return sha256(cat(id, u32(LEAVES + q), u16(0x8282), sha256(cat(id, u32(q), u16(0x8080), ...ends))));
}

/** Builds the whole key. It takes a few seconds, so it reports progress and lets the page breathe. */
export async function buildKey(id, seed, progress = (_) => {}) {
  const nodes = new Array(2 * LEAVES);
  for (let q = 0; q < LEAVES; q++) {
    nodes[LEAVES + q] = leafNode(id, seed, q);
    if (q % 32 === 31) { progress((q + 1) / LEAVES); await new Promise((r) => setTimeout(r)); }
  }
  for (let r = LEAVES - 1; r > 0; r--) nodes[r] = sha256(cat(id, u32(r), u16(0x8383), nodes[2 * r], nodes[2 * r + 1]));
  return { seed, nodes, idBytes: id, id: "0x" + hex(id), root: "0x" + hex(nodes[1]) };
}
export const keyFrom = (secret, progress) =>
  buildKey(sha256(cat(utf8("lasso key id"), secret)).slice(0, 16), sha256(cat(utf8("lasso key seed"), secret)), progress);

/** Signs once with leaf q. Signing two different messages with one leaf would leak the key. */
export function sign(key, q, message) {
  if (!Number.isInteger(q) || q < 0 || q >= LEAVES) throw new Error("This owner key has no signatures left. Replace it.");
  const id = key.idBytes, c = crypto.getRandomValues(new Uint8Array(32));
  const digest = sha256(cat(id, u32(q), u16(0x8181), c, bytes(message)));
  const digits = Array.from(digest).flatMap((b) => [b >> 4, b & 15]);
  const sum = digits.reduce((n, d) => n + 15 - d, 0);
  digits.push(sum >> 8, (sum >> 4) & 15, sum & 15);
  const h = step(id, q);
  const parts = digits.map((d, i) => { let v = h(i, 255, key.seed); for (let j = 0; j < d; j++) v = h(i, j, v); return v; });
  const path = [];
  for (let r = LEAVES + q; r > 1; r >>= 1) path.push(key.nodes[r ^ 1]);
  return "0x" + hex(cat(u32(q), u32(3), c, ...parts, u32(6), ...path));
}
