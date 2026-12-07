import { createHash, timingSafeEqual } from "node:crypto";
import type { OidcJwk, OidcJwks } from "./oidc-principal-verifier";
import type {
  ApprovedJwksSource,
  RevocationAuthority,
} from "./production-oidc-authentication-adapter";

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;

export interface OidcProviderClientConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Additional discovery endpoint origins explicitly trusted by deployment config. */
  readonly allowedEndpointOrigins?: readonly string[];
  readonly timeoutMs?: number;
  /** Explicit loopback HTTP exception only for disposable provider tests. */
  readonly allowInsecureLoopbackForTests?: boolean;
}

interface ProviderMetadata {
  readonly issuer: string;
  readonly jwks_uri: string;
  readonly introspection_endpoint: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDisposableLoopbackAllowed(allowInsecureLoopbackForTests: boolean): boolean {
  return (
    allowInsecureLoopbackForTests === true &&
    process.env.VIBRESS_DISPOSABLE_ONLY === "true" &&
    process.env.NODE_ENV !== "production"
  );
}

function configuredIssuer(value: string, allowInsecureLoopbackForTests: boolean): URL {
  const url = new URL(value);
  const localHttp =
    isDisposableLoopbackAllowed(allowInsecureLoopbackForTests) &&
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if ((!localHttp && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new Error("OIDC issuer must be HTTPS (HTTP is allowed only for explicit disposable loopback tests)");
  }
  return url;
}

async function responseJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new Error("OIDC provider request failed");
  const length = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) throw new Error("OIDC provider response exceeds limit");
  if (!response.body) throw new Error("OIDC provider response is empty");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error("OIDC provider response exceeds limit");
    }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new Error("OIDC provider response is invalid JSON"); }
}

/** Discovery, signing keys, and per-request introspection from one configured issuer. */
export class OidcProviderClient implements ApprovedJwksSource, RevocationAuthority {
  readonly #issuer: URL;
  readonly #issuerText: string;
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #allowedOrigins: ReadonlySet<string>;
  readonly #timeoutMs: number;
  readonly #allowInsecureLoopbackForTests: boolean;
  #metadata: ProviderMetadata | null = null;

  constructor(config: OidcProviderClientConfig) {
    this.#allowInsecureLoopbackForTests = config.allowInsecureLoopbackForTests === true;
    this.#issuer = configuredIssuer(config.issuer, this.#allowInsecureLoopbackForTests);
    this.#issuerText = config.issuer;
    if (this.#issuerText !== this.#issuer.href) throw new Error("OIDC issuer must use its canonical URL form");
    if (!config.clientId.trim() || !config.clientSecret) throw new Error("OIDC confidential client credentials are required");
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error("OIDC timeout must be 100-30000ms");
    this.#clientId = config.clientId;
    this.#clientSecret = config.clientSecret;
    this.#timeoutMs = timeoutMs;
    this.#allowedOrigins = new Set([this.#issuer.origin, ...(config.allowedEndpointOrigins ?? []).map(origin => new URL(origin).origin)]);
  }

  async load(): Promise<OidcJwks> {
    const metadata = await this.#discovery();
    const body = await this.#get(metadata.jwks_uri);
    if (!record(body) || !Array.isArray(body.keys) || body.keys.length === 0 || body.keys.length > 32) {
      throw new Error("OIDC JWKS is unavailable or outside bounds");
    }
    const keys: OidcJwk[] = body.keys.map(key => {
      if (!record(key)) throw new Error("OIDC JWKS contains a malformed key");
      return { kty: key.kty, kid: key.kid, alg: key.alg, use: key.use, n: key.n, e: key.e,
        crv: key.crv, x: key.x, y: key.y };
    }).filter(key => key.use !== "enc");
    if (keys.length === 0) throw new Error("OIDC JWKS has no signing keys");
    return { keys };
  }

  async isActive(input: { token: string; tokenDigest: string; issuer: string; subject: string }): Promise<boolean> {
    if (typeof input.token !== "string" || input.token.length === 0 || input.token.length > 16_384 ||
        input.issuer !== this.#issuerText || !input.subject || input.subject.length > 512 ||
        !/^[a-f0-9]{64}$/.test(input.tokenDigest)) return false;
    const actualDigest = createHash("sha256").update(input.token).digest();
    const expectedDigest = Buffer.from(input.tokenDigest, "hex");
    if (!timingSafeEqual(actualDigest, expectedDigest)) return false;
    const metadata = await this.#discovery();
    const endpoint = this.#endpoint(metadata.introspection_endpoint);
    const credentials = Buffer.from(`${this.#clientId}:${this.#clientSecret}`).toString("base64");
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(this.#timeoutMs),
      headers: {
        authorization: `Basic ${credentials}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({ token: input.token, token_type_hint: "access_token" }),
    });
    const body = await responseJson(response);
    if (!record(body)) throw new Error("OIDC introspection response is invalid");
    if (body.active !== true) return false;
    return typeof body.sub === "string" && body.sub === input.subject;
  }

  async #discovery(): Promise<ProviderMetadata> {
    if (this.#metadata) return this.#metadata;
    const discovery = new URL(`${this.#issuerText.replace(/\/$/, "")}/.well-known/openid-configuration`);
    const body = await this.#get(discovery.href);
    if (!record(body) || body.issuer !== this.#issuerText || typeof body.jwks_uri !== "string" ||
        typeof body.introspection_endpoint !== "string") throw new Error("OIDC discovery metadata is invalid");
    const metadata = Object.freeze({ issuer: body.issuer, jwks_uri: body.jwks_uri, introspection_endpoint: body.introspection_endpoint });
    this.#endpoint(metadata.jwks_uri);
    this.#endpoint(metadata.introspection_endpoint);
    this.#metadata = metadata;
    return metadata;
  }

  #endpoint(value: string): string {
    const endpoint = new URL(value);
    const localHttp =
      isDisposableLoopbackAllowed(this.#allowInsecureLoopbackForTests) &&
      endpoint.protocol === "http:" &&
      ["127.0.0.1", "localhost", "::1"].includes(endpoint.hostname);
    if ((!localHttp && endpoint.protocol !== "https:") || !this.#allowedOrigins.has(endpoint.origin) ||
        endpoint.username || endpoint.password || endpoint.hash) throw new Error("OIDC endpoint is outside configured trust boundary");
    return endpoint.href;
  }

  async #get(url: string): Promise<unknown> {
    return responseJson(await fetch(url, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(this.#timeoutMs),
      headers: { accept: "application/json" },
    }));
  }
}
