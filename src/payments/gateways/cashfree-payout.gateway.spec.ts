import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { constants, generateKeyPairSync, privateDecrypt } from 'crypto';
import type { RegisterBeneficiaryInput } from '../interfaces/payout-gateway.interface';
import { CashfreePayoutGateway } from './cashfree-payout.gateway';

const BASE = 'https://sandbox.cashfree.com/payout';

/** Config with client id + secret; extra keys (like the public key) on top. */
function makeConfig(extra: Record<string, string> = {}): ConfigService {
  const values: Record<string, string> = {
    CASH_FREE_PAYOUT_CLIENT_ID: 'CF_CLIENT',
    CASH_FREE_PAYOUT_SECRET: 'CF_SECRET',
    ...extra,
  };
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

/**
 * Cashfree Payouts v2 versions the API by the `x-api-version` header, not the
 * path, and takes identifiers on GETs as query params. These tests pin each
 * call to a route that exists (verified against the sandbox).
 */
describe('CashfreePayoutGateway routes', () => {
  let fetchMock: jest.Mock;
  let gateway: CashfreePayoutGateway;

  beforeEach(() => {
    delete process.env.CASHFREE_PAYOUT_ENV; // sandbox
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    });
    global.fetch = fetchMock;
    gateway = new CashfreePayoutGateway(makeConfig());
  });

  const calledUrl = () => fetchMock.mock.calls[0][0] as string;

  it('registers a beneficiary at POST /payout/beneficiary', async () => {
    await gateway.registerBeneficiary({
      beneficiaryId: 'BENE_1',
      name: 'Test Host',
    } as RegisterBeneficiaryInput);

    expect(calledUrl()).toBe(`${BASE}/beneficiary`);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });
  });

  it('looks up a beneficiary with beneficiary_id as a query param', async () => {
    await gateway.getBeneficiary('BENE 1');

    expect(calledUrl()).toBe(`${BASE}/beneficiary?beneficiary_id=BENE%201`);
  });

  it('looks up a transfer with transfer_id as a query param', async () => {
    await gateway.getTransfer('PAYOUT_1');

    expect(calledUrl()).toBe(`${BASE}/transfers?transfer_id=PAYOUT_1`);
  });

  it('creates a transfer at POST /payout/transfers', async () => {
    await gateway.createTransfer({
      transferId: 'PAYOUT_1',
      beneficiaryId: 'BENE_1',
      amount: 100,
      mode: 'banktransfer',
    } as unknown as Parameters<CashfreePayoutGateway['createTransfer']>[0]);

    expect(calledUrl()).toBe(`${BASE}/transfers`);
  });
});

describe('CashfreePayoutGateway auth and errors', () => {
  const input = {
    beneficiaryId: 'BENE_1',
    name: 'Test Host',
  } as RegisterBeneficiaryInput;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    });
    global.fetch = fetchMock;
  });

  const sentHeaders = () =>
    (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers;

  it('sends x-cf-signature when a public key is configured', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const gateway = new CashfreePayoutGateway(
      makeConfig({
        // Stored the way a single-line env var holds it.
        CASH_FREE_PAYOUT_PUBLIC_KEY: publicKey.replace(/\n/g, '\\n'),
      }),
    );

    await gateway.registerBeneficiary(input);

    const plain = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING },
      Buffer.from(sentHeaders()['x-cf-signature'], 'base64'),
    ).toString('utf8');
    expect(plain).toMatch(/^CF_CLIENT\.\d+$/);
  });

  it('omits x-cf-signature without a public key (IP allowlist mode)', async () => {
    const gateway = new CashfreePayoutGateway(makeConfig());

    await gateway.registerBeneficiary(input);

    expect(sentHeaders()).not.toHaveProperty('x-cf-signature');
  });

  it("hides Cashfree's message from the host on an auth failure", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: () => Promise.resolve({ message: 'IP not whitelisted' }),
    });
    const gateway = new CashfreePayoutGateway(makeConfig());

    const error = await gateway.registerBeneficiary(input).catch((e) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as Error).message).not.toMatch(/whitelist|cashfree/i);
    // A setup problem won't fix itself, so don't promise a quick retry.
    expect((error as Error).message).not.toMatch(/few minutes/i);
    expect((error as Error).message).toMatch(/weren't saved/i);
  });

  it('suggests a quick retry when Cashfree itself is failing', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      json: () => Promise.resolve({ message: 'upstream error' }),
    });
    const gateway = new CashfreePayoutGateway(makeConfig());

    const error = await gateway.registerBeneficiary(input).catch((e) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as Error).message).toMatch(/few minutes/i);
    expect((error as Error).message).not.toMatch(/upstream|cashfree/i);
  });

  it('hides missing credentials from the host', async () => {
    const gateway = new CashfreePayoutGateway(
      makeConfig({ CASH_FREE_PAYOUT_CLIENT_ID: '' }),
    );

    const error = await gateway.registerBeneficiary(input).catch((e) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as Error).message).not.toMatch(/credential|cashfree/i);
    expect((error as Error).message).not.toMatch(/few minutes/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('hides an unreadable public key from the host as a setup problem', async () => {
    const gateway = new CashfreePayoutGateway(
      makeConfig({ CASH_FREE_PAYOUT_PUBLIC_KEY: 'not a key' }),
    );

    const error = await gateway.registerBeneficiary(input).catch((e) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as Error).message).toMatch(/weren't saved/i);
    expect((error as Error).message).not.toMatch(/decoder|unsupported|key/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('re-links the existing beneficiary when the bank account is already registered', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: () =>
          Promise.resolve({
            code: 'beneficiary_already_exists',
            message:
              'Beneficiary with the given bank_account_number and bank_ifsc already exists',
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            beneficiary_id: 'STAYLY_TEST_1',
            beneficiary_status: 'VERIFIED',
          }),
      });
    const gateway = new CashfreePayoutGateway(makeConfig());

    const result = await gateway.registerBeneficiary({
      ...input,
      accountNumber: '026291800001191',
      ifsc: 'YESB0000262',
    });

    expect(result).toEqual({
      beneficiaryId: 'STAYLY_TEST_1',
      status: 'verified',
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      `${BASE}/beneficiary?bank_account_number=026291800001191&bank_ifsc=YESB0000262`,
    );
  });
});
