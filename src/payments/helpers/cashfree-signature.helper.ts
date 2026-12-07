import { constants, publicEncrypt } from 'crypto';

/** PEM armour: `-----BEGIN <label>-----` … `-----END <label>-----`. */
const PEM_PATTERN = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/;
/** PEM bodies are base64 wrapped at 64 characters per line. */
const PEM_LINE_WIDTH = 64;

/**
 * Rebuilds a PEM key from a single-line env var, however its line breaks were
 * mangled: literal `\n` escapes (Render, Vercel, `.env` files), CRLFs, or no
 * breaks at all between header, body and footer. Anything that isn't PEM
 * armour is returned trimmed, for the crypto call to reject.
 */
export function normalizePem(raw: string): string {
  const unescaped = raw.replace(/\\r/g, '').replace(/\\n/g, '\n').trim();
  const match = PEM_PATTERN.exec(unescaped);
  if (!match) return unescaped;

  const [, label, body] = match;
  const base64 = body.replace(/\s/g, '');
  const lines = base64.match(new RegExp(`.{1,${PEM_LINE_WIDTH}}`, 'g')) ?? [];
  return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`].join(
    '\n',
  );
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
