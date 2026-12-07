import { constants, publicEncrypt } from 'crypto';

/**
 * Restores a PEM key stored in a single-line env var, where newlines are often
 * written as literal `\n` (Render, Vercel and most `.env` files).
 */
export function normalizePem(raw: string): string {
  return raw.replace(/\\n/g, '\n').trim();
}

/**
 * Cashfree Payouts "Public Key" two-factor auth, the alternative to an IP
 * allowlist: RSA-OAEP encrypt `"<clientId>.<unix seconds>"` with the public
 * key downloaded from the Cashfree dashboard, and send it base64-encoded in
 * the `x-cf-signature` header. The timestamp makes each signature short-lived,
 * so build a fresh one per request.
 */
export function buildCashfreePayoutSignature(
  clientId: string,
  publicKeyPem: string,
  now: Date = new Date(),
): string {
  const payload = `${clientId}.${Math.floor(now.getTime() / 1000)}`;
  return publicEncrypt(
    { key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING },
    Buffer.from(payload, 'utf8'),
  ).toString('base64');
}
