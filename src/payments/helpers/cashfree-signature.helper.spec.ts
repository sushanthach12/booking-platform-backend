import { constants, generateKeyPairSync, privateDecrypt } from 'crypto';
import {
  buildCashfreePayoutSignature,
  normalizePem,
} from './cashfree-signature.helper';

describe('buildCashfreePayoutSignature', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  it('RSA-OAEP encrypts "<clientId>.<unix seconds>" as base64', () => {
    const now = new Date('2026-12-07T10:00:00Z');

    const signature = buildCashfreePayoutSignature('CF_CLIENT', publicKey, now);

    const plain = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING },
      Buffer.from(signature, 'base64'),
    ).toString('utf8');
    expect(plain).toBe(`CF_CLIENT.${Math.floor(now.getTime() / 1000)}`);
  });

  it('accepts a key whose newlines were escaped for a single-line env var', () => {
    const escaped = publicKey.replace(/\n/g, '\\n');

    expect(() =>
      buildCashfreePayoutSignature('CF_CLIENT', normalizePem(escaped)),
    ).not.toThrow();
  });
});
