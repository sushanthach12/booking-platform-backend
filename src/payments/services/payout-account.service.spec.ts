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
