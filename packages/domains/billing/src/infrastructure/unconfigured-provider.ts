import {
  BillingProvider,
  BillingCreateCustomerInput,
  BillingCheckoutInput,
  BillingCheckoutResult,
  BillingPortalInput,
  BillingPortalResult,
  BillingSubscriptionInfo,
} from "../domain/provider";
import { BillingDomainError } from "../application/billing-service";

export class UnconfiguredBillingProvider implements BillingProvider {
  readonly name = "unconfigured" as const;
  readonly isConfigured = false;

  private notConfigured(): never {
    throw new BillingDomainError(
      "BILLING_NOT_CONFIGURED",
      "Billing provider is not configured",
    );
  }

  async createCustomer(_input: BillingCreateCustomerInput): Promise<string> {
    this.notConfigured();
  }

  async createCheckoutSession(
    _input: BillingCheckoutInput,
  ): Promise<BillingCheckoutResult> {
    this.notConfigured();
  }

  async createBillingPortalSession(
    _input: BillingPortalInput,
  ): Promise<BillingPortalResult> {
    this.notConfigured();
  }

  async getSubscription(
    _providerSubscriptionId: string,
  ): Promise<BillingSubscriptionInfo | null> {
    this.notConfigured();
  }

  async cancelSubscription(_providerSubscriptionId: string): Promise<void> {
    this.notConfigured();
  }

  async verifyWebhookSignature(
    _payload: string | Buffer,
    _signatureHeader: string | null | undefined,
  ): Promise<boolean> {
    return false;
  }

  async parseWebhookEvent(_payload: string | Buffer): Promise<{
    id: string;
    type: string;
    created: number;
    data: Record<string, unknown>;
  }> {
    this.notConfigured();
  }
}
