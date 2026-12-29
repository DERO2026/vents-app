// DEF-013 for service bookings: after a Wallet payment whose answer was lost,
// remember the booking reference ON THE DEVICE (it survives the app closing)
// so the next tap re-checks that reference -- the server answers
// 'already_paid' if the first debit went through -- instead of creating a new
// booking that would be debited again.

const STORE = 'vents.unconfirmedWalletPins.v1';
export const PIN_TTL_MS = 24 * 60 * 60 * 1000;

export interface WalletPin { ref: string; intent: string; at: number }

function load(): Record<string, WalletPin> {
  try { const r = localStorage.getItem(STORE); return r ? JSON.parse(r) : {}; } catch { return {}; }
}
function save(s: Record<string, WalletPin>) {
  try { localStorage.setItem(STORE, JSON.stringify(s)); } catch { /* best effort */ }
}

export function pinUnconfirmed(scope: string, intent: string, ref: string, now = Date.now()): void {
  const s = load(); s[scope] = { ref, intent, at: now }; save(s);
}
export function getPin(scope: string, now = Date.now()): WalletPin | null {
  const s = load(); const p = s[scope];
  if (!p) return null;
  if (now - p.at > PIN_TTL_MS) { delete s[scope]; save(s); return null; }
  return p;
}
export function clearPin(scope: string): void {
  const s = load(); delete s[scope]; save(s);
}
