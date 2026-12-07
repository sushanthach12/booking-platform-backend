import { ConflictException, NotFoundException } from '@nestjs/common';
import type { PayoutAccountEntity } from '../entities/payout-account.entity';
import type { PayoutGatewayFactory } from '../factories/payout-gateway.factory';
import type { PayoutEncryptionHelper } from '../helpers/payout-encryption.helper';
import type { IPayoutAccountRepository } from '../repositories/interfaces/payout-account.repository.interface';
import type { IPayoutRepository } from '../repositories/interfaces/payout.repository.interface';
import { PayoutAccountService } from './payout-account.service';

const HOST_ID = 'host-1';

function account(overrides: Partial<PayoutAccountEntity>): PayoutAccountEntity {
  return {
    id: 'acc-1',
    hostId: HOST_ID,
    isPrimary: false,
    ...overrides,
  } as PayoutAccountEntity;
}

describe('PayoutAccountService.addAccount beneficiary id', () => {
  const HOST_UUID = 'd52092ac-83ed-440b-b629-acba38c92d9c';
  let registerBeneficiary: jest.Mock;
  let service: PayoutAccountService;

  beforeEach(() => {
    registerBeneficiary = jest.fn().mockResolvedValue({
      beneficiaryId: 'returned',
      status: 'VERIFIED',
    });
    const repository = {
      countByHost: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((data: object) => ({
        id: 'acc-1',
        createdAt: new Date(),
        ...data,
      })),
    };
    service = new PayoutAccountService(
      repository as unknown as IPayoutAccountRepository,
      {} as IPayoutRepository,
      { encrypt: (v: string) => v } as PayoutEncryptionHelper,
      {
        getDefaultGateway: () => ({ registerBeneficiary }),
      } as unknown as PayoutGatewayFactory,
    );
  });

  const addAndCaptureId = async (): Promise<string> => {
    await service.addAccount(HOST_UUID, {
      accountHolder: 'Test Host',
      accountNumber: '026291800001191',
      ifsc: 'YESB0000262',
      bankName: 'Yes Bank',
    } as never);
    const [[input]] = registerBeneficiary.mock.calls as [
      [{ beneficiaryId: string }],
    ];
    return input.beneficiaryId;
  };

  it('uses only characters Cashfree accepts, within 50 chars', async () => {
    const id = await addAndCaptureId();
    expect(id).toMatch(/^[A-Za-z0-9_|.]+$/);
    expect(id.length).toBeLessThanOrEqual(50);
  });

  it('is unique per account so a host can add more than one', async () => {
    const first = await addAndCaptureId();
    registerBeneficiary.mockClear();
    const second = await addAndCaptureId();
    expect(first).not.toBe(second);
  });
});

describe('PayoutAccountService.removeAccount', () => {
  let repository: jest.Mocked<
    Pick<IPayoutAccountRepository, 'findByIdAndHost' | 'delete' | 'setPrimary'>
  >;
  let payoutRepository: jest.Mocked<
    Pick<IPayoutRepository, 'hasInFlightForAccount'>
  >;
  let service: PayoutAccountService;

  beforeEach(() => {
    repository = {
      findByIdAndHost: jest.fn(),
      delete: jest.fn(),
      setPrimary: jest.fn(),
    };
    payoutRepository = {
      hasInFlightForAccount: jest.fn().mockResolvedValue(false),
    };
    service = new PayoutAccountService(
      repository as unknown as IPayoutAccountRepository,
      payoutRepository as unknown as IPayoutRepository,
      {} as PayoutEncryptionHelper,
      {} as PayoutGatewayFactory,
    );
  });

  it('refuses to remove the primary account with a 409 and changes nothing', async () => {
    repository.findByIdAndHost.mockResolvedValue(account({ isPrimary: true }));

    await expect(
      service.removeAccount(HOST_ID, 'acc-1'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(repository.delete).not.toHaveBeenCalled();
    expect(repository.setPrimary).not.toHaveBeenCalled();
  });

  it('removes a non-primary account without touching the primary', async () => {
    repository.findByIdAndHost.mockResolvedValue(account({ isPrimary: false }));

    await service.removeAccount(HOST_ID, 'acc-1');

    expect(repository.delete).toHaveBeenCalledWith('acc-1');
    expect(repository.setPrimary).not.toHaveBeenCalled();
  });

  it('refuses with a 409 while a payout to the account is in flight', async () => {
    repository.findByIdAndHost.mockResolvedValue(account({ isPrimary: false }));
    payoutRepository.hasInFlightForAccount.mockResolvedValue(true);

    await expect(
      service.removeAccount(HOST_ID, 'acc-1'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(repository.delete).not.toHaveBeenCalled();
  });

  it('returns 404 for an account the host does not own', async () => {
    repository.findByIdAndHost.mockResolvedValue(null);

    await expect(
      service.removeAccount(HOST_ID, 'acc-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
