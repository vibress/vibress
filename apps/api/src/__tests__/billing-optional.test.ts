import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import { buildApp } from "../main";
import { billingService, setBillingServiceForTests } from "../services";
import {
  BillingService,
  UnconfiguredBillingProvider,
  DrizzleBillingCustomerRepository,
  DrizzleBillingPlanMappingRepository,
  DrizzleBillingWebhookEventRepository,
  DrizzleBillingEventRepository,
} from "@vibress/billing";
import {
  DrizzleMemberRepository,
  DrizzleMemberAuthTokenRepository,
  DrizzleMemberSessionRepository,
  MemberAuthService,
} from "@vibress/members";
import { DrizzlePlanRepository, PlansService } from "@vibress/plans";
import { DrizzleProductRepository, ProductsService } from "@vibress/products";
import { DrizzleOfferRepository, OffersService } from "@vibress/offers";
import {
  DrizzleSubscriptionRepository,
  SubscriptionsService,
} from "@vibress/subscriptions";

describe("Optional Stripe billing — unconfigured runtime behavior", () => {
  let app: FastifyInstance;
  const originalBillingService = billingService;
  const prevStripeKey = process.env.STRIPE_SECRET_KEY;
  const prevStripeWebhook = process.env.STRIPE_WEBHOOK_SECRET;

  beforeAll(async () => {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;

    const memberRepo = new DrizzleMemberRepository();
    const planRepo = new DrizzlePlanRepository();
    const productRepo = new DrizzleProductRepository();
    const offerRepo = new DrizzleOfferRepository();
    const subRepo = new DrizzleSubscriptionRepository();

    const offersService = new OffersService(
      offerRepo,
      async (id) => !!(await productRepo.findById(id)),
      async (id) => !!(await planRepo.findById(id)),
    );

    const unconfiguredService = new BillingService({
      provider: new UnconfiguredBillingProvider(),
      customerRepo: new DrizzleBillingCustomerRepository(),
      mappingRepo: new DrizzleBillingPlanMappingRepository(),
      webhookEventRepo: new DrizzleBillingWebhookEventRepository(),
      billingEventRepo: new DrizzleBillingEventRepository(),
      subscriptionsService: new SubscriptionsService(subRepo),
      offersService,
      planRepository: planRepo,
      productRepository: productRepo,
      memberRepository: memberRepo,
      memberEmailProvider: (m) => m.email,
      portalUrl: "http://localhost:7777",
      successPath: "/account",
      cancelPath: "/plans",
    });

    setBillingServiceForTests(unconfiguredService);
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    setBillingServiceForTests(originalBillingService);
    if (prevStripeKey !== undefined) {
      process.env.STRIPE_SECRET_KEY = prevStripeKey;
    } else {
      delete process.env.STRIPE_SECRET_KEY;
    }
    if (prevStripeWebhook !== undefined) {
      process.env.STRIPE_WEBHOOK_SECRET = prevStripeWebhook;
    } else {
      delete process.env.STRIPE_WEBHOOK_SECRET;
    }
    await app.close();
  });

  it("boots and serves health endpoints cleanly without Stripe credentials", async () => {
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: "ok" });

    const live = await app.inject({ method: "GET", url: "/health/live" });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toMatchObject({ status: "ok" });
  });

  it("fails closed on Stripe webhook endpoint with 503 when Stripe is not configured", async () => {
    const payload = JSON.stringify({
      id: "evt_unconfigured_test",
      type: "customer.subscription.created",
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: "sub_forged" } },
    });

    // Without signature header
    const resNoSig = await app.inject({
      method: "POST",
      url: "/api/webhooks/v1/billing/stripe",
      headers: { "content-type": "application/json" },
      payload,
    });
    expect(resNoSig.statusCode).toBe(503);
    expect(resNoSig.json()).toMatchObject({
      errors: [
        {
          code: "BILLING_NOT_CONFIGURED",
          message: "Billing provider is not configured",
        },
      ],
    });

    // With a Stripe-like signature header (must never bypass)
    const resWithSig = await app.inject({
      method: "POST",
      url: "/api/webhooks/v1/billing/stripe",
      headers: {
        "content-type": "application/json",
        "stripe-signature": "t=1700000000,v1=forgedsignature",
      },
      payload,
    });
    expect(resWithSig.statusCode).toBe(503);
    expect(resWithSig.json()).toMatchObject({
      errors: [
        {
          code: "BILLING_NOT_CONFIGURED",
          message: "Billing provider is not configured",
        },
      ],
    });
  });

  it("allows free plan checkout while failing closed with 503 on paid checkout and portal", async () => {
    const memberRepo = new DrizzleMemberRepository();
    const productRepo = new DrizzleProductRepository();
    const planRepo = new DrizzlePlanRepository();
    const productsService = new ProductsService(productRepo);
    const plansService = new PlansService(
      planRepo,
      async (id) => !!(await productRepo.findById(id)),
    );

    // Create member + verify session
    let magicLinkUrl = "";
    const authService = new MemberAuthService(
      memberRepo,
      new DrizzleMemberAuthTokenRepository(),
      new DrizzleMemberSessionRepository(),
      {
        async sendMagicLink(input: { to: string; magicLinkUrl: string }) {
          magicLinkUrl = input.magicLinkUrl;
        },
      },
      () => true,
    );
    const suffix = `${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
    await authService.requestAuthLink(`nostripe-${suffix}@example.test`);
    const token = new URL(magicLinkUrl).searchParams.get("token") || "";
    const verifyRes = await app.inject({
      method: "POST",
      url: "/api/members/v1/auth/verify",
      payload: { token },
    });
    expect(verifyRes.statusCode).toBe(200);
    const setCookie = String(verifyRes.headers["set-cookie"] || "");
    const memberCookie = setCookie.split(";")[0] || "";

    // Seed a free product/plan and a paid product/plan
    const freeProduct = await productsService.createProduct(
      { key: `free-${suffix}`, name: "Free Membership" },
      null,
    );
    const freePlan = await plansService.createPlan(
      {
        productId: freeProduct.id,
        key: "free",
        name: "Free",
        billingType: "free",
        billingInterval: "month",
        intervalCount: 1,
        amountMinor: 0,
        currency: "USD",
      },
      null,
    );
    const paidProduct = await productsService.createProduct(
      { key: `paid-${suffix}`, name: "Paid Membership" },
      null,
    );
    const paidPlan = await plansService.createPlan(
      {
        productId: paidProduct.id,
        key: "monthly",
        name: "Monthly",
        billingType: "recurring",
        billingInterval: "month",
        intervalCount: 1,
        amountMinor: 1000,
        currency: "USD",
      },
      null,
    );

    // Free plan checkout succeeds without Stripe
    const freeCheckout = await app.inject({
      method: "POST",
      url: "/api/members/v1/billing/checkout",
      headers: { cookie: memberCookie, origin: "http://localhost:7777" },
      payload: { planId: freePlan.id },
    });
    expect(freeCheckout.statusCode).toBe(200);
    expect(freeCheckout.json().checkoutUrl).toContain("/account");

    // Paid plan checkout fails closed with 503 BILLING_NOT_CONFIGURED
    const paidCheckout = await app.inject({
      method: "POST",
      url: "/api/members/v1/billing/checkout",
      headers: { cookie: memberCookie, origin: "http://localhost:7777" },
      payload: { planId: paidPlan.id },
    });
    expect(paidCheckout.statusCode).toBe(503);
    expect(paidCheckout.json()).toMatchObject({
      errors: [{ code: "BILLING_NOT_CONFIGURED" }],
    });

    // Billing portal fails closed with 503 BILLING_NOT_CONFIGURED
    const portalRes = await app.inject({
      method: "POST",
      url: "/api/members/v1/billing/portal",
      headers: { cookie: memberCookie, origin: "http://localhost:7777" },
    });
    expect(portalRes.statusCode).toBe(503);
    expect(portalRes.json()).toMatchObject({
      errors: [{ code: "BILLING_NOT_CONFIGURED" }],
    });
  });

  it("preserves member auth enforcement on billing checkout and portal routes", async () => {
    const checkoutRes = await app.inject({
      method: "POST",
      url: "/api/members/v1/billing/checkout",
      headers: { origin: "http://localhost:7777" },
      payload: { planId: "00000000-0000-0000-0000-000000000000" },
    });
    expect(checkoutRes.statusCode).toBe(401);

    const portalRes = await app.inject({
      method: "POST",
      url: "/api/members/v1/billing/portal",
      headers: { origin: "http://localhost:7777" },
    });
    expect(portalRes.statusCode).toBe(401);
  });
});
