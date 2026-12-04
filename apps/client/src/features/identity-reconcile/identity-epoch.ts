/**
 * wiki-v2 #125: the identity epoch. Every identity boundary in this browser (a verified sign-in, a sign-out that ended
 * the platform session) sets one same-origin localStorage key to a fresh random value. Other same-origin pages (the
 * admin console) record it at boot and reload when it changes, so nothing rendered or cached for the previous identity
 * survives a switch made in another tab.
 *
 * Cross-app contract: the key is exactly `ccc-identity-epoch` and the value is opaque (a random UUID), never identity
 * data. Best effort by design: storage or `crypto.randomUUID` may be unavailable, and the console then falls back to
 * its own identity check, so a failure here never breaks a sign-in or a sign-out.
 */
export const IDENTITY_EPOCH_KEY = "ccc-identity-epoch";

export function bumpIdentityEpoch(): void {
  try {
    localStorage.setItem(IDENTITY_EPOCH_KEY, crypto.randomUUID());
  } catch {
    // Storage blocked or full, or an insecure context without randomUUID: see the module note.
  }
}
