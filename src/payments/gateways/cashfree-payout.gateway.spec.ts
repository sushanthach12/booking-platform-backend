import type { ConfigService } from '@nestjs/config';
import type { RegisterBeneficiaryInput } from '../interfaces/payout-gateway.interface';
import { CashfreePayoutGateway } from './cashfree-payout.gateway';

const BASE = 'https://sandbox.cashfree.com/payout';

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
    const config = {
      get: (key: string) => `test-${key}`,
    } as unknown as ConfigService;
    gateway = new CashfreePayoutGateway(config);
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
