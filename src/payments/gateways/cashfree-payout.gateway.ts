import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  EBeneficiaryStatus,
  EPayoutAccountType,
} from '../enums/payout-account.enum';
import {
  buildCashfreePayoutSignature,
  normalizePem,
} from '../helpers/cashfree-signature.helper';
import { getCashfreePayoutBaseUrl } from '../helpers/cashfree.helper';
import type {
  BeneficiaryResult,
  CreateTransferInput,
  IPayoutGateway,
  PayoutWebhookEvent,
  PayoutWebhookResult,
  RegisterBeneficiaryInput,
  TransferResult,
} from '../interfaces/payout-gateway.interface';

const PAYOUT_API_VERSION = '2024-01-01';
const HTTP_CONFLICT = 409;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;
/**
 * What a host sees when adding an account fails on our side. Cashfree's own
 * message stays in the server log: it can reveal setup details and isn't
 * something the host can act on. Either way nothing was saved, since the
 * account is only stored after Cashfree accepts it.
 */
/** Our Cashfree setup is wrong (auth, IP allowlist, missing keys): a retry won't help soon. */
const HOST_SETUP_MESSAGE =
  "Adding bank accounts isn't available right now. Your details weren't saved, so you can try again later.";
/** Cashfree is erroring or unreachable: likely temporary. */
const HOST_OUTAGE_MESSAGE =
  "We couldn't reach our payout partner, so your account wasn't added. Please try again in a few minutes.";
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
/** Raw Cashfree transfer statuses that mean "accepted / in flight". */
const ACCEPTED_TRANSFER_STATUSES = new Set([
  'RECEIVED',
  'PENDING',
  'APPROVAL_PENDING',
  'ACKNOWLEDGED',
  'SUCCESS',
]);

/**
 * Cashfree Payouts v2 gateway — beneficiary registration (Phase 5). Uses static
 * header auth with credentials separate from the PG. Instantiated by
 * `PayoutGatewayFactory`.
 */
@Injectable()
export class CashfreePayoutGateway implements IPayoutGateway {
  private readonly logger = new Logger(CashfreePayoutGateway.name);
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly baseUrl: string;
  /** Cashfree 2FA public key (PEM); when set, requests are signed instead of relying on an IP allowlist. */
  private readonly publicKey: string | null;

  constructor(configService: ConfigService) {
    // Read (not getOrThrow) so the app still boots without payout creds; the
    // request fails clearly only when a payout operation is actually invoked.
    this.clientId =
      configService.get<string>('CASH_FREE_PAYOUT_CLIENT_ID') ?? '';
    this.clientSecret =
      configService.get<string>('CASH_FREE_PAYOUT_SECRET') ?? '';
    this.baseUrl = getCashfreePayoutBaseUrl();
    const rawKey = configService.get<string>('CASH_FREE_PAYOUT_PUBLIC_KEY');
    this.publicKey = rawKey ? normalizePem(rawKey) : null;
  }

  async registerBeneficiary(
    input: RegisterBeneficiaryInput,
  ): Promise<BeneficiaryResult> {
    this.ensureConfigured();

    const response = await fetch(`${this.baseUrl}/beneficiary`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(this.buildBeneficiaryBody(input)),
    });

    if (response.ok) {
      const data = (await response.json()) as {
        beneficiary_id?: string;
        beneficiary_status?: string;
      };
      return {
        beneficiaryId: data.beneficiary_id ?? input.beneficiaryId,
        status: this.mapStatus(data.beneficiary_status),
      };
    }

    // Already registered (same id, or same bank account under another id,
    // e.g. a removed account added back) → re-link the existing beneficiary.
    if (response.status === HTTP_CONFLICT) {
      this.logger.warn(
        `Beneficiary ${input.beneficiaryId} conflicts with an existing one; re-linking`,
      );
      const existing = await this.findExistingBeneficiary(input);
      if (existing) return existing;
    }

    const message = await this.extractError(response);
    this.logger.error(
      `registerBeneficiary failed (${response.status}): ${message}${this.setupHint(response.status)}`,
    );
    throw this.hostFacingError(response.status);
  }

  async getBeneficiary(
    beneficiaryId: string,
  ): Promise<BeneficiaryResult | null> {
    return this.lookupBeneficiary(
      `beneficiary_id=${encodeURIComponent(beneficiaryId)}`,
      beneficiaryId,
    );
  }

  /**
   * The beneficiary a 409 collided with: by bank account + IFSC for a bank
   * account (Cashfree allows one beneficiary per account), else by our id.
   */
  private async findExistingBeneficiary(
    input: RegisterBeneficiaryInput,
  ): Promise<BeneficiaryResult | null> {
    if (input.accountNumber && input.ifsc) {
      const byAccount = await this.lookupBeneficiary(
        `bank_account_number=${encodeURIComponent(input.accountNumber)}` +
          `&bank_ifsc=${encodeURIComponent(input.ifsc)}`,
        input.beneficiaryId,
      );
      if (byAccount) return byAccount;
    }
    return this.getBeneficiary(input.beneficiaryId);
  }

  /** `GET /beneficiary?<query>`; null when Cashfree has no match. */
  private async lookupBeneficiary(
    query: string,
    fallbackId: string,
  ): Promise<BeneficiaryResult | null> {
    this.ensureConfigured();

    const response = await fetch(`${this.baseUrl}/beneficiary?${query}`, {
      method: 'GET',
      headers: this.buildHeaders(),
    });

    if (response.status === HTTP_NOT_FOUND) return null;
    if (!response.ok) {
      const message = await this.extractError(response);
      this.logger.error(
        `getBeneficiary failed (${response.status}): ${message}${this.setupHint(response.status)}`,
      );
      throw this.hostFacingError(response.status);
    }

    const data = (await response.json()) as {
      beneficiary_id?: string;
      beneficiary_status?: string;
    };
    return {
      beneficiaryId: data.beneficiary_id ?? fallbackId,
      status: this.mapStatus(data.beneficiary_status),
    };
  }

  async createTransfer(input: CreateTransferInput): Promise<TransferResult> {
    this.ensureConfigured();

    const response = await fetch(`${this.baseUrl}/transfers`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({
        transfer_id: input.transferId,
        transfer_amount: input.amount,
        transfer_mode: input.mode,
        transfer_remarks: input.remarks ?? 'Stayly host payout',
        beneficiary_details: { beneficiary_id: input.beneficiaryId },
      }),
    });

    if (response.ok) {
      return this.parseTransfer(await response.json(), input.transferId);
    }

    // On a server error, never blindly re-create: confirm via GET first.
    if (response.status >= HTTP_SERVER_ERROR) {
      const existing = await this.getTransfer(input.transferId);
      if (existing) return existing;
      const message = await this.extractError(response);
      throw new ServiceUnavailableException(
        `Cashfree transfer failed (retryable): ${message}`,
      );
    }

    // 4XX (e.g. INVALID_BENE) — not retryable; surface as rejected.
    const data = (await response.json().catch(() => ({}))) as {
      status?: string;
      message?: string;
    };
    this.logger.error(
      `createTransfer rejected (${response.status}): ${data.message ?? response.statusText}${this.setupHint(response.status)}`,
    );
    // 401/403 is our credentials or IP allowlist, not the host's account:
    // record it as a platform-side error so the host isn't told to fix their bank.
    const isAuthFailure =
      response.status === HTTP_UNAUTHORIZED ||
      response.status === HTTP_FORBIDDEN;
    return {
      transferId: input.transferId,
      cfTransferId: null,
      status: isAuthFailure
        ? 'PAYOUT_INTERNAL_ERROR'
        : (data.status ?? 'FAILED'),
      accepted: false,
    };
  }

  async getTransfer(transferId: string): Promise<TransferResult | null> {
    this.ensureConfigured();

    const response = await fetch(
      `${this.baseUrl}/transfers?transfer_id=${encodeURIComponent(transferId)}`,
      { method: 'GET', headers: this.buildHeaders() },
    );

    if (response.status === HTTP_NOT_FOUND) return null;
    if (!response.ok) {
      const message = await this.extractError(response);
      throw new ServiceUnavailableException(
        `Cashfree getTransfer failed: ${message}`,
      );
    }
    return this.parseTransfer(await response.json(), transferId);
  }

  private parseTransfer(payload: unknown, fallbackId: string): TransferResult {
    const data = (payload ?? {}) as {
      transfer_id?: string;
      cf_transfer_id?: string | number;
      status?: string;
    };
    const status = (data.status ?? '').toUpperCase();
    return {
      transferId: data.transfer_id ?? fallbackId,
      cfTransferId: data.cf_transfer_id ? String(data.cf_transfer_id) : null,
      status,
      accepted: ACCEPTED_TRANSFER_STATUSES.has(status),
    };
  }

  /**
   * Verify the signature and parse the body in one step (mirrors the PG's
   * `webhookPayment`). The caller just checks `valid` and acts on `event`.
   */
  webhookPayout(
    rawBody: string,
    signature: string,
    timestamp: string,
  ): PayoutWebhookResult {
    if (!this.verifySignature(signature, rawBody, timestamp)) {
      this.logger.warn('Rejected payout webhook with invalid signature');
      return { valid: false, error: 'Invalid webhook signature' };
    }

    const event = this.parseWebhook(rawBody);
    if (!event) {
      return { valid: false, error: 'Unparseable webhook body' };
    }

    return { valid: true, event };
  }

  private verifySignature(
    signature: string,
    rawBody: string,
    timestamp: string,
  ): boolean {
    if (!this.clientSecret || !signature) return false;
    const expected = createHmac('sha256', this.clientSecret)
      .update(timestamp + rawBody)
      .digest('base64');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private parseWebhook(rawBody: string): PayoutWebhookEvent | null {
    let parsed: {
      type?: string;
      data?: Record<string, unknown> & {
        transfer_id?: string;
        status_code?: string;
        status_description?: string;
        transfer_utr?: string;
      };
    };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return null;
    }

    const eventType = (parsed.type ?? '').toUpperCase();
    const transferId = parsed.data?.transfer_id;

    // Operational events (LOW_BALANCE_ALERT, CREDIT_CONFIRMATION,
    // BENEFICIARY_INCIDENT, BULK_TRANSFER_REJECTED) carry no transfer_id — they
    // don't map to a payout row. Acknowledge them (so the caller returns 200)
    // and log the ones ops needs to see, rather than treating a valid event as
    // an unparseable/spoofed body. Only a truly typeless body is unparseable.
    if (!transferId) {
      if (!eventType) return null;
      this.logOperationalEvent(eventType, parsed.data);
      return {
        transferId: '',
        eventType,
        statusCode: null,
        statusDescription: null,
        transferUtr: null,
        outcome: 'ignored',
      };
    }

    return {
      transferId,
      eventType,
      statusCode: parsed.data?.status_code ?? null,
      statusDescription: parsed.data?.status_description ?? null,
      transferUtr: parsed.data?.transfer_utr ?? null,
      outcome: this.mapWebhookOutcome(eventType),
    };
  }

  /**
   * Non-transfer payout events have no payout row to update, but some are
   * operationally critical. LOW_BALANCE_ALERT in particular means the payout
   * fund source is low and pending payouts will start failing with
   * INSUFFICIENT_BALANCE — surface it loudly. (Hook a pager/Slack alert here.)
   */
  private logOperationalEvent(eventType: string, data: unknown): void {
    const detail = JSON.stringify(data ?? {});
    switch (eventType) {
      case 'LOW_BALANCE_ALERT':
        this.logger.error(
          `Cashfree payout LOW_BALANCE_ALERT — top up the payout fund source; ` +
            `pending payouts will fail with INSUFFICIENT_BALANCE. ${detail}`,
        );
        break;
      case 'BENEFICIARY_INCIDENT':
        this.logger.warn(`Cashfree payout BENEFICIARY_INCIDENT: ${detail}`);
        break;
      case 'BULK_TRANSFER_REJECTED':
        this.logger.warn(`Cashfree payout BULK_TRANSFER_REJECTED: ${detail}`);
        break;
      case 'CREDIT_CONFIRMATION':
        this.logger.log(`Cashfree payout CREDIT_CONFIRMATION: ${detail}`);
        break;
      default:
        this.logger.warn(
          `Unhandled payout webhook event without transfer_id: ${eventType}`,
        );
    }
  }

  private mapWebhookOutcome(eventType: string): PayoutWebhookEvent['outcome'] {
    switch (eventType.toUpperCase()) {
      case 'TRANSFER_SUCCESS':
        return 'paid';
      case 'TRANSFER_FAILED':
      case 'TRANSFER_REVERSED':
      case 'TRANSFER_REJECTED':
        return 'failed';
      case 'TRANSFER_ACKNOWLEDGED':
        return 'processing';
      default:
        return 'ignored';
    }
  }

  private buildBeneficiaryBody(
    input: RegisterBeneficiaryInput,
  ): Record<string, unknown> {
    const instrument =
      input.accountType === EPayoutAccountType.UPI
        ? { vpa: input.upiId }
        : {
            bank_account_number: input.accountNumber,
            bank_ifsc: input.ifsc,
          };

    const body: Record<string, unknown> = {
      beneficiary_id: input.beneficiaryId,
      beneficiary_name: input.name,
      beneficiary_instrument_details: instrument,
    };

    if (input.email || input.phone) {
      body.beneficiary_contact_details = {
        beneficiary_email: input.email,
        beneficiary_phone: input.phone,
        beneficiary_country_code: '+91',
      };
    }
    return body;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-version': PAYOUT_API_VERSION,
      'x-client-id': this.clientId,
      'x-client-secret': this.clientSecret,
    };
    // Signed per request: the signature embeds a timestamp and expires.
    if (this.publicKey) {
      headers['x-cf-signature'] = this.signOrFail(this.publicKey);
    }
    return headers;
  }

  /**
   * An unreadable public key is a setup problem on our side: log the crypto
   * error for us and give the host the same "not available" message as other
   * setup failures, never OpenSSL's wording.
   */
  private signOrFail(publicKey: string): string {
    try {
      return buildCashfreePayoutSignature(this.clientId, publicKey);
    } catch (error) {
      this.logger.error(
        `Could not sign Cashfree payout request: ${(error as Error).message}. ` +
          'Check CASH_FREE_PAYOUT_PUBLIC_KEY is the PEM public key from the Cashfree Payouts dashboard.',
      );
      throw new ServiceUnavailableException(HOST_SETUP_MESSAGE);
    }
  }

  private mapStatus(raw?: string): EBeneficiaryStatus {
    switch (raw?.toUpperCase()) {
      case 'VERIFIED':
        return EBeneficiaryStatus.VERIFIED;
      case 'INVALID':
        return EBeneficiaryStatus.INVALID;
      case 'FAILED':
        return EBeneficiaryStatus.FAILED;
      case 'INITIATED':
      default:
        return EBeneficiaryStatus.INITIATED;
    }
  }

  private async extractError(response: Response): Promise<string> {
    try {
      const data = (await response.json()) as { message?: string };
      return data.message ?? response.statusText;
    } catch {
      return response.statusText;
    }
  }

  private ensureConfigured(): void {
    if (!this.clientId || !this.clientSecret) {
      this.logger.error(
        'Cashfree payout credentials are not configured (CASH_FREE_PAYOUT_CLIENT_ID / CASH_FREE_PAYOUT_SECRET)',
      );
      throw new ServiceUnavailableException(HOST_SETUP_MESSAGE);
    }
  }

  /** Setup failures (auth / allowlist) get the "try later" copy; anything else reads as a temporary outage. */
  private hostFacingError(status: number): ServiceUnavailableException {
    const setupProblem =
      status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN;
    return new ServiceUnavailableException(
      setupProblem ? HOST_SETUP_MESSAGE : HOST_OUTAGE_MESSAGE,
    );
  }

  /** Points whoever reads the log at the likely fix for an auth failure. */
  private setupHint(status: number): string {
    if (status !== HTTP_UNAUTHORIZED && status !== HTTP_FORBIDDEN) return '';
    return ' (check CASH_FREE_PAYOUT_CLIENT_ID/SECRET, CASHFREE_PAYOUT_ENV, and the Payouts IP allowlist or 2FA public key in the Cashfree dashboard)';
  }
}
