import { AsyncLocalStorage } from "node:async_hooks";
import type { ActionTransaction, InstallationId } from "@vibress/platform-kernel";
import {
  assertVerifiedScope,
  isVerifiedScope,
  type VerifiedScope,
} from "./scope";
import type {
  CommitBoundaryAuthorityValidator,
  ReadyV2AuthorityFence,
  ReadyV2AuthorityFenceResult,
} from "./ready-v2-fence";

export interface TenantUnitOfWorkOptions {
  readonly installationId?: InstallationId;
  /** Authenticated runtime role expected from the configured pool. */
  readonly expectedDatabaseRole?: string;
  readonly readyV2Fence?: ReadyV2AuthorityFence;
  readonly commitBoundaryValidator?: CommitBoundaryAuthorityValidator;
}

export interface QueryResult<TRow = unknown> {
  readonly rows: TRow[];
  readonly rowCount: number | null;
  readonly command?: string;
}

export interface Queryable {
  query<TRow = unknown>(
    sql: string,
    parameters?: readonly unknown[],
  ): Promise<QueryResult<TRow>>;
}

export interface PoolClientLike extends Queryable {
  /**
   * Returns the connection to the pool. Pass `true` to destroy it instead,
   * which is required whenever the connection's session state is unknown.
   */
  release(destroy?: boolean): void;
}

export interface PoolLike {
  connect(): Promise<PoolClientLike>;
}

export interface ScopedTransaction extends ActionTransaction {
  readonly scope: VerifiedScope;
  markRollbackOnly(reason: string): void;
}

export interface TenantUnitOfWorkRunner {
  run<T>(
    scope: VerifiedScope,
    work: (transaction: ScopedTransaction) => Promise<T>,
  ): Promise<T>;
}

export class TenantTransactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantTransactionError";
  }
}

export class TenantScopeSwitchError extends TenantTransactionError {
  constructor() {
    super(
      "nested tenant unit of work cannot switch application, tenant, principal or policy scope",
    );
    this.name = "TenantScopeSwitchError";
  }
}

export class TenantTransactionRollbackOnlyError extends TenantTransactionError {
  readonly reason: string;

  constructor(reason: string) {
    super(`transaction is rollback-only: ${reason}`);
    this.name = "TenantTransactionRollbackOnlyError";
    this.reason = reason;
  }
}

export class TenantScopeMutationError extends TenantTransactionError {
  constructor() {
    super(
      "scoped transactions cannot mutate vibress tenant context (set_config/SET)",
    );
    this.name = "TenantScopeMutationError";
  }
}

export class TenantContextMismatchError extends TenantTransactionError {
  constructor(expected: string, actual: string) {
    super(
      `database tenant context mismatch (expected ${expected}, received ${actual})`,
    );
    this.name = "TenantContextMismatchError";
  }
}

export class TenantRoleSwitchError extends TenantTransactionError {
  constructor(
    message = "scoped transactions cannot switch database role (SET ROLE / SET SESSION AUTHORIZATION)",
  ) {
    super(message);
    this.name = "TenantRoleSwitchError";
  }
}

export class TenantAsyncEscapeError extends TenantTransactionError {
  constructor() {
    super(
      "database work escaped the unit of work or used a settled transaction and was rejected",
    );
    this.name = "TenantAsyncEscapeError";
  }
}

interface RollbackState {
  value: boolean;
  reason: string | null;
}

interface TransactionState {
  sealed: boolean;
  inFlight: number;
}

interface ActiveTransaction {
  readonly scope: VerifiedScope;
  readonly client: PoolClientLike;
  readonly rollback: RollbackState;
  readonly state: TransactionState;
}

interface TransactionIdentity {
  readonly currentUser: string;
  readonly sessionUser: string;
  readonly currentUserIsSuperuser: boolean;
  readonly currentUserBypassesRls: boolean;
  readonly sessionUserHasPrivilegedRole: boolean;
}

const transactionStorage = new AsyncLocalStorage<ActiveTransaction>();

function sameScope(left: VerifiedScope, right: VerifiedScope): boolean {
  return (
    left.applicationId === right.applicationId &&
    left.tenantId === right.tenantId &&
    left.principal.id === right.principal.id &&
    left.authorization.policyVersion === right.authorization.policyVersion
  );
}

/**
 * Application code executed via ScopedTransaction is trusted Tier-1 application
 * logic within the installation. In-process SQL pattern inspection is an
 * active defense-in-depth safeguard against accidental or subtle GUC tampering,
 * NOT a sandboxing mechanism for untrusted SQL or malicious third-party code.
 * Untrusted code must run in an isolated process/container sandbox.
 *
 * Direct GUC mutations, role changes, transaction control and server-side
 * procedural entry points are rejected before execution. The pre-commit probe
 * also verifies both role and tenant context, destroying a connection whose
 * session state changed outside the guarded SQL surface.
 */
interface ScopedSqlToken {
  readonly kind: "identifier" | "string" | "symbol" | "unsupportedIdentifier";
  readonly value: string;
  readonly quoted?: boolean;
  readonly unicodeRaw?: string;
  readonly unicodeEscaped?: boolean;
}

function readQuotedIdentifier(
  sql: string,
  start: number,
): { readonly value: string; readonly nextIndex: number } {
  let value = "";
  let index = start + 1;
  while (index < sql.length) {
    if (sql[index] === '"' && sql[index + 1] === '"') {
      value += '"';
      index += 2;
    } else if (sql[index] === '"') {
      return { value, nextIndex: index + 1 };
    } else {
      value += sql[index];
      index += 1;
    }
  }
  return { value, nextIndex: index };
}

function decodeUnicodeIdentifier(
  value: string,
  escapeCharacter = "\\",
): string | null {
  let decoded = "";
  for (let index = 0; index < value.length; ) {
    if (!value.startsWith(escapeCharacter, index)) {
      decoded += value[index];
      index += 1;
      continue;
    }
    const escapeIndex = index + escapeCharacter.length;
    if (value.startsWith(escapeCharacter, escapeIndex)) {
      decoded += escapeCharacter;
      index = escapeIndex + escapeCharacter.length;
      continue;
    }
    const wide = value[escapeIndex] === "+";
    const hexStart = escapeIndex + (wide ? 1 : 0);
    const hexLength = wide ? 6 : 4;
    const hex = value.slice(hexStart, hexStart + hexLength);
    if (hex.length !== hexLength || !/^[0-9a-f]+$/i.test(hex)) return null;
    let codePoint = Number.parseInt(hex, 16);
    if (
      codePoint === 0 ||
      codePoint > 0x10ffff ||
      (wide && codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return null;
    }
    index = hexStart + hexLength;
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const lowEscapeStart = index;
      if (!value.startsWith(escapeCharacter, lowEscapeStart)) return null;
      const lowHexStart = lowEscapeStart + escapeCharacter.length;
      const lowHex = value.slice(lowHexStart, lowHexStart + 4);
      const lowSurrogate = Number.parseInt(lowHex, 16);
      if (
        lowHex.length !== 4 ||
        !/^[0-9a-f]{4}$/i.test(lowHex) ||
        lowSurrogate < 0xdc00 ||
        lowSurrogate > 0xdfff
      ) {
        return null;
      }
      codePoint =
        0x10000 +
        ((codePoint - 0xd800) << 10) +
        (lowSurrogate - 0xdc00);
      index = lowHexStart + 4;
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      return null;
    }
    decoded += String.fromCodePoint(codePoint);
  }
  return decoded;
}

function tokenizeScopedSql(
  sql: string,
  standardConformingStrings: boolean,
): ScopedSqlToken[] {
  const tokens: ScopedSqlToken[] = [];
  let index = 0;

  const pushSymbol = (value: string): void => {
    tokens.push({ kind: "symbol", value });
  };

  while (index < sql.length) {
    const current = sql[index]!;
    const next = sql[index + 1];

    if (/\s/.test(current)) {
      index += 1;
      continue;
    }
    if (current === "-" && next === "-") {
      while (
        index < sql.length &&
        sql[index] !== "\n" &&
        sql[index] !== "\r"
      ) {
        index += 1;
      }
      continue;
    }
    if (current === "/" && next === "*") {
      index += 2;
      let depth = 1;
      while (index < sql.length && depth > 0) {
        if (sql[index] === "/" && sql[index + 1] === "*") {
          depth += 1;
          index += 2;
        } else if (sql[index] === "*" && sql[index + 1] === "/") {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if ((current === "u" || current === "U") && next === "&" && sql[index + 2] === '"') {
      const quoted = readQuotedIdentifier(sql, index + 2);
      tokens.push({
        kind: "identifier",
        value: "",
        quoted: true,
        unicodeRaw: quoted.value,
      });
      index = quoted.nextIndex;
      continue;
    }

    if (current === "'") {
      const previous = sql[index - 1];
      const beforePrevious = sql[index - 2];
      const escapePrefix =
        ((previous === "e" || previous === "E") &&
          !/[\w$]/.test(beforePrevious ?? "")) ||
        (previous === "&" &&
          (beforePrevious === "u" || beforePrevious === "U") &&
          !/[\w$]/.test(sql[index - 3] ?? ""));
      const backslashEscapes = !standardConformingStrings || escapePrefix;
      let value = "";
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "\\" && backslashEscapes) {
          if (value.length < 64 && sql[index + 1] !== undefined) {
            value += sql[index + 1];
          }
          index += Math.min(2, sql.length - index);
        } else if (sql[index] === "'" && sql[index + 1] === "'") {
          if (value.length < 64) value += "'";
          index += 2;
        } else if (sql[index] === "'") {
          index += 1;
          break;
        } else {
          if (value.length < 64) value += sql[index];
          index += 1;
        }
      }
      tokens.push({ kind: "string", value });
      continue;
    }

    if (current === '"') {
      const quoted = readQuotedIdentifier(sql, index);
      tokens.push({
        kind: "identifier",
        value: quoted.value.slice(0, 64),
        quoted: true,
      });
      index = quoted.nextIndex;
      continue;
    }

    if (current === "$") {
      // PostgreSQL accepts high-bit characters in identifier and dollar-tag
      // positions; keep this scanner aligned with its lexical boundaries.
      const delimiter = /^\$([A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(sql.slice(index))?.[0];
      if (delimiter) {
        const start = index + delimiter.length;
        const end = sql.indexOf(delimiter, start);
        const body = end < 0 ? "" : sql.slice(start, end);
        tokens.push({
          kind: "string",
          value: body.length <= 64 ? body.toLowerCase() : "",
        });
        index = end < 0 ? sql.length : end + delimiter.length;
        continue;
      }
    }

    if (isPostgresIdentifierStart(current)) {
      const start = index;
      index += 1;
      while (
        index < sql.length &&
        isPostgresIdentifierContinuation(sql[index]!)
      ) {
        index += 1;
      }
      tokens.push({
        kind: "identifier",
        value: sql.slice(start, index).toLowerCase(),
      });
      continue;
    }

    pushSymbol(current);
    index += 1;
  }

  return tokens.map((token, index) => {
    if (token.unicodeRaw === undefined) return token;
    let escapeCharacter = "\\";
    if (tokens[index + 1]?.value === "uescape") {
      const escapeToken = tokens[index + 2];
      if (
        escapeToken?.kind !== "string" ||
        Array.from(escapeToken.value).length !== 1 ||
        /[0-9a-f+\s'"]/i.test(escapeToken.value)
      ) {
        return { kind: "unsupportedIdentifier", value: "" };
      }
      escapeCharacter = escapeToken.value;
    }
    const decoded = decodeUnicodeIdentifier(token.unicodeRaw, escapeCharacter);
    return decoded === null
      ? { kind: "unsupportedIdentifier", value: "" }
      : {
          kind: "identifier",
          value: decoded,
          quoted: true,
          unicodeEscaped: true,
        };
  });
}

function isPostgresIdentifierStart(character: string): boolean {
  return /[A-Za-z_]/.test(character) || character.charCodeAt(0) >= 0x80;
}

function isPostgresIdentifierContinuation(character: string): boolean {
  return /[A-Za-z0-9_$]/.test(character) || character.charCodeAt(0) >= 0x80;
}

function settingNameAt(
  tokens: readonly ScopedSqlToken[],
  index: number,
): {
  readonly value: string;
  readonly nextIndex: number;
  readonly qualified: boolean;
  readonly components: readonly string[];
} | null {
  const first = tokens[index];
  if (!first || first.kind !== "identifier") return null;
  const components = [first.value];
  let nextIndex = index + 1;
  while (
    tokens[nextIndex]?.kind === "symbol" &&
    tokens[nextIndex]?.value === "." &&
    tokens[nextIndex + 1]?.kind === "identifier"
  ) {
    components.push(tokens[nextIndex + 1]!.value);
    nextIndex += 2;
  }
  return {
    value: components.join("."),
    nextIndex,
    qualified: components.length > 1,
    components,
  };
}

function updatesPgSettings(tokens: readonly ScopedSqlToken[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const commandToken = tokens[index];
    if (commandToken?.kind !== "identifier" || commandToken.quoted) continue;
    const command = commandToken.value;
    let targetIndex = index + 1;
    if (command === "update" && tokens[targetIndex]?.value === "only") {
      targetIndex += 1;
    } else if (command === "delete") {
      if (tokens[targetIndex]?.value !== "from") continue;
      targetIndex += 1;
      if (tokens[targetIndex]?.value === "only") targetIndex += 1;
    } else if (command === "insert" || command === "merge") {
      if (tokens[targetIndex]?.value !== "into") continue;
      targetIndex += 1;
    } else if (command !== "update") {
      continue;
    }
    if (tokens[targetIndex]?.value === "only") targetIndex += 1;
    const target = settingNameAt(tokens, targetIndex);
    const components = target?.components ?? [];
    if (
      (components.length === 1 && components[0] === "pg_settings") ||
      (components.length >= 2 &&
        components[components.length - 2] === "pg_catalog" &&
        components[components.length - 1] === "pg_settings")
    ) {
      return true;
    }
  }
  return false;
}

function assertNoGuardedMutation(sql: string): void {
  for (const standardConformingStrings of [true, false]) {
    const tokens = tokenizeScopedSql(sql, standardConformingStrings);

    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.kind === "unsupportedIdentifier") {
        throw new TenantScopeMutationError();
      }
    }

    if (updatesPgSettings(tokens)) {
      throw new TenantTransactionError(
        "scoped SQL cannot modify PostgreSQL session settings",
      );
    }

    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      const functionNameEnd =
        token.unicodeEscaped && tokens[index + 1]?.value === "uescape"
          ? index + 3
          : index + 1;
      if (
        token.kind === "identifier" &&
        token.value.toLowerCase() === "set_config" &&
        tokens[functionNameEnd]?.kind === "symbol" &&
        tokens[functionNameEnd]?.value === "("
      ) {
        const firstArgument = tokens[functionNameEnd + 1];
        if (
          firstArgument?.kind === "string" &&
          ["role", "session_authorization", "authorization"].includes(
            firstArgument.value,
          )
        ) {
          throw new TenantRoleSwitchError();
        }
        throw new TenantScopeMutationError();
      }
    }

    for (let start = 0; start < tokens.length; ) {
      let statementEnd = start;
      while (
        statementEnd < tokens.length &&
        !(
          tokens[statementEnd]?.kind === "symbol" &&
          tokens[statementEnd]?.value === ";"
        )
      ) {
        statementEnd += 1;
      }
      const command = tokens[start];
      if (
        command?.kind === "identifier" &&
        !command.quoted &&
        [
          "abort",
          "begin",
          "call",
          "commit",
          "do",
          "end",
          "prepare",
          "release",
          "rollback",
          "savepoint",
          "start",
        ].includes(command.value)
      ) {
        throw new TenantTransactionError(
          "scoped SQL cannot control transaction boundaries or execute procedural code",
        );
      }
      if (
        command?.kind === "identifier" &&
        !command.quoted &&
        (command.value === "set" || command.value === "reset")
      ) {
        let settingIndex = start + 1;
        if (["session", "local"].includes(tokens[settingIndex]?.value ?? "")) {
          settingIndex += 1;
        }
        if (
          command.value === "set" &&
          tokens[settingIndex]?.value === "session" &&
          tokens[settingIndex + 1]?.value === "authorization"
        ) {
          throw new TenantRoleSwitchError();
        }
        if (command.value === "reset" && tokens[settingIndex]?.value === "session") {
          settingIndex += 1;
        }
        const setting = settingNameAt(tokens, settingIndex);
        const settingName = setting?.value.toLowerCase();
        if (command.value === "set" && settingName === "transaction") {
          throw new TenantTransactionError(
            "scoped SQL cannot change transaction characteristics",
          );
        }
        if (["role", "session_authorization", "authorization"].includes(settingName ?? "")) {
          throw new TenantRoleSwitchError();
        }
        if (
          settingName === "all" ||
          settingName === "standard_conforming_strings" ||
          settingName?.startsWith("vibress.")
        ) {
          throw new TenantScopeMutationError();
        }
        if (command.value === "reset") {
          throw new TenantTransactionError(
            "scoped SQL cannot reset PostgreSQL session settings",
          );
        }
        if (
          tokens[start + 1]?.value !== "local" ||
          settingName !== "lock_timeout"
        ) {
          throw new TenantTransactionError(
            "scoped SQL can set only transaction-local lock_timeout",
          );
        }
      }
      start =
        statementEnd < tokens.length ? statementEnd + 1 : tokens.length;
    }
  }
}

function createScopedTransaction(
  client: PoolClientLike,
  scope: VerifiedScope,
  rollback: RollbackState,
  state: TransactionState,
): ScopedTransaction {
  const markRollbackOnly = (reason: string): void => {
    if (!rollback.value) {
      rollback.reason = reason;
    }
    rollback.value = true;
  };
  return {
    scope,
    query: async <TRow = unknown>(
      sql: string,
      parameters?: readonly unknown[],
    ): Promise<QueryResult<TRow>> => {
      if (state.sealed) {
        throw new TenantAsyncEscapeError();
      }
      if (rollback.value) {
        throw new TenantTransactionRollbackOnlyError(
          rollback.reason ?? "transaction marked rollback-only",
        );
      }
      try {
        assertNoGuardedMutation(sql);
      } catch (error) {
        markRollbackOnly(
          error instanceof TenantRoleSwitchError
            ? "role switch attempt detected"
            : error instanceof TenantScopeMutationError
              ? "scope mutation attempt detected"
              : "transaction control attempt detected",
        );
        throw error;
      }
      state.inFlight += 1;
      try {
        return await client.query<TRow>(sql, parameters);
      } finally {
        state.inFlight -= 1;
      }
    },
    markRollbackOnly,
  };
}

/**
 * Executes tenant-owned work inside one PostgreSQL transaction whose
 * transaction-local context is set on that exact connection.
 *
 * Guarantees:
 * - a verified scope is required; callers cannot pass a bare tenant id;
 * - application, tenant and principal context are applied with `set_config(...,
 *   true)` and read back before any callback work runs;
 * - nested units of work may reuse the parent only for the identical scope;
 * - a caught inner failure marks the outer unit rollback-only, even if the
 *   callback swallows the error;
 * - an aborted PostgreSQL transaction can never COMMIT successfully;
 * - work that escapes the awaited callback is rejected and cannot use the
 *   connection after settlement;
 * - direct scope/role mutations, transaction control, and procedural entry
 *   points are rejected through the scoped SQL surface;
 * - application, tenant, principal and role context is re-verified before
 *   COMMIT;
 * - connections are always released, and destroyed whenever their session
 *   state is unknown, so pooled reuse cannot leak context or a raised role.
 */
export class TenantUnitOfWork implements TenantUnitOfWorkRunner {
  readonly #pool: PoolLike;
  readonly #options: TenantUnitOfWorkOptions;

  constructor(pool: PoolLike, options: TenantUnitOfWorkOptions = {}) {
    if (
      process.env.NODE_ENV === "production" &&
      !options.expectedDatabaseRole
    ) {
      throw new TenantTransactionError(
        "expectedDatabaseRole is required for production scoped transactions",
      );
    }
    if (options.expectedDatabaseRole?.trim() === "") {
      throw new TenantTransactionError("expectedDatabaseRole must be non-empty");
    }
    this.#pool = pool;
    this.#options = options;
  }

  /** A real outermost transaction, not a structural runner or caller flag. */
  assertOutermost(): void {
    if (!(#pool in this) || transactionStorage.getStore()) throw new TenantTransactionError("outermost recovery transaction required");
  }

  runOutermost<T>(scope: VerifiedScope,work:(transaction:ScopedTransaction)=>Promise<T>,
    onSettlement:(outcome:"COMMITTED"|"ROLLED_BACK")=>void):Promise<T>{
    TenantUnitOfWork.prototype.assertOutermost.call(this);
    return this.#run(scope,work,onSettlement);
  }

  run<T>(scope:VerifiedScope,work:(transaction:ScopedTransaction)=>Promise<T>):Promise<T>{
    return this.#run(scope,work);
  }

  async #run<T>(scope:VerifiedScope,work:(transaction:ScopedTransaction)=>Promise<T>,
    onSettlement?:(outcome:"COMMITTED"|"ROLLED_BACK")=>void):Promise<T>{
    assertVerifiedScope(scope);
    if (!isVerifiedScope(scope)) {
      throw new TenantTransactionError("invalid verified scope");
    }

    const active = transactionStorage.getStore();
    if (active) {
      if (!sameScope(active.scope, scope)) {
        // A prohibited scope switch is a security event: never let the outer
        // transaction commit after the attempt, even if the caller catches it.
        active.rollback.value = true;
        active.rollback.reason = "nested tenant scope switch rejected";
        throw new TenantScopeSwitchError();
      }
      if (active.state.sealed) {
        throw new TenantAsyncEscapeError();
      }
      if (active.rollback.value) {
        throw new TenantTransactionRollbackOnlyError(
          active.rollback.reason ?? "parent transaction is rollback-only",
        );
      }
      const nested = createScopedTransaction(
        active.client,
        scope,
        active.rollback,
        active.state,
      );
      try {
        return await work(nested);
      } catch (error) {
        active.rollback.value = true;
        active.rollback.reason =
          error instanceof Error ? error.message : "nested unit of work failed";
        throw error;
      }
    }

    const client = await this.#pool.connect();
    const rollback: RollbackState = { value: false, reason: null };
    const state: TransactionState = { sealed: false, inFlight: 0 };
    let settled = false;
    let destroy = false;
    let commitAttempted = false;
    let acknowledged:"COMMITTED"|"ROLLED_BACK"|undefined;
    try {
      const begin=await client.query("BEGIN");
      if(onSettlement&&begin.command!=="BEGIN")throw new TenantTransactionError("BEGIN acknowledgment unavailable");
      const identity = await applyTenantContext(
        client,
        scope,
        this.#options.expectedDatabaseRole,
        this.#options.installationId,
      );
      let fenceSnapshot: ReadyV2AuthorityFenceResult | undefined;
      if (this.#options.readyV2Fence) {
        if (!this.#options.installationId) {
          throw new TenantTransactionError(
            "installationId is required when readyV2Fence is configured",
          );
        }
        fenceSnapshot = await this.#options.readyV2Fence.assertReadyV2({
          principalId: scope.principal.id,
          applicationId: scope.applicationId,
          installationId: this.#options.installationId,
          tenantId: scope.tenantId,
        });
      }
      const transaction = createScopedTransaction(
        client,
        scope,
        rollback,
        state,
      );
      let result: T;
      try {
        result = await transactionStorage.run(
          { scope, client, rollback, state },
          () => work(transaction),
        );
      } finally {
        // Seal before any settlement SQL runs: work that escaped the awaited
        // callback can no longer reach the connection once the unit settles.
        state.sealed = true;
      }

      if (state.inFlight > 0) {
        rollback.value = true;
        rollback.reason = "async database work escaped the unit of work";
        settled = true;
        // Destroy instead of rolling back: ROLLBACK would queue behind the
        // escaped query, and the connection must never be reused.
        destroy = true;
        throw new TenantAsyncEscapeError();
      }

      if (rollback.value) {
        const rolledBack = await safeRollback(client,!!onSettlement);
        if(rolledBack&&!commitAttempted)acknowledged="ROLLED_BACK";
        settled = true;
        destroy = !rolledBack;
        throw new TenantTransactionRollbackOnlyError(
          rollback.reason ?? "transaction marked rollback-only",
        );
      }

      // A callback can swallow a PostgreSQL error while the transaction is
      // already aborted. COMMIT would silently become ROLLBACK, so probe first.
      // Re-read scope, role and effective bypass attributes before COMMIT; any
      // drift is rolled back and the connection destroyed.
      let probe: TransactionIdentity;
      let probeScope: {
        readonly applicationId: string | null;
        readonly installationId: string | null;
        readonly tenantId: string | null;
        readonly principalId: string | null;
      };
      try {
        const probed = await client.query<{
          current_user: string;
          session_user: string;
          current_user_is_superuser: boolean;
          current_user_bypasses_rls: boolean;
          session_user_has_privileged_role: boolean;
          application_id: string | null;
          installation_id: string | null;
          tenant_id: string | null;
          principal_id: string | null;
        }>(
          `SELECT
             current_setting('vibress.application_id', true) AS application_id,
             current_setting('vibress.installation_id', true) AS installation_id,
             current_setting('vibress.tenant_id', true) AS tenant_id,
             current_setting('vibress.principal_id', true) AS principal_id,
             current_user AS current_user,
             session_user AS session_user,
             COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), TRUE) AS current_user_is_superuser,
             COALESCE((SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user), TRUE) AS current_user_bypasses_rls,
             EXISTS (
               SELECT 1 FROM pg_roles AS elevated
               WHERE (elevated.rolsuper OR elevated.rolbypassrls)
                 AND pg_has_role(session_user, elevated.rolname, 'MEMBER')
             ) AS session_user_has_privileged_role`,
        );
        const row = probed.rows[0];
        if (!row) {
          throw new Error("commit probe returned no row");
        }
        probe = {
          currentUser: row.current_user,
          sessionUser: row.session_user,
          currentUserIsSuperuser: row.current_user_is_superuser,
          currentUserBypassesRls: row.current_user_bypasses_rls,
          sessionUserHasPrivilegedRole: row.session_user_has_privileged_role,
        };
        probeScope = {
          applicationId: row.application_id,
          installationId: row.installation_id,
          tenantId: row.tenant_id,
          principalId: row.principal_id,
        };
      } catch (error) {
        rollback.value = true;
        rollback.reason =
          error instanceof Error ? error.message : "transaction is aborted";
        const rolledBack = await safeRollback(client,!!onSettlement);
        if(rolledBack&&!commitAttempted)acknowledged="ROLLED_BACK";
        settled = true;
        // A failed scope/role probe cannot establish pooled session safety.
        destroy = true;
        throw new TenantTransactionRollbackOnlyError(rollback.reason);
      }

      if (
        probe.currentUser !== identity.currentUser ||
        probe.sessionUser !== identity.sessionUser ||
        probe.currentUserIsSuperuser !== identity.currentUserIsSuperuser ||
        probe.currentUserBypassesRls !== identity.currentUserBypassesRls ||
        probe.sessionUserHasPrivilegedRole !== identity.sessionUserHasPrivilegedRole
      ) {
        if(await safeRollback(client,!!onSettlement))acknowledged="ROLLED_BACK";
        settled = true;
        destroy = true;
        throw new TenantRoleSwitchError(
          `database role changed during the transaction (expected ${identity.currentUser}/${identity.sessionUser}, received ${probe.currentUser}/${probe.sessionUser})`,
        );
      }

      if (
        probeScope.applicationId !== scope.applicationId ||
        probeScope.installationId !== (this.#options.installationId ?? "") ||
        probeScope.tenantId !== scope.tenantId ||
        probeScope.principalId !== scope.principal.id
      ) {
        const rolledBack = await safeRollback(client, !!onSettlement);
        if (rolledBack && !commitAttempted) acknowledged = "ROLLED_BACK";
        settled = true;
        destroy = true;
        throw new TenantContextMismatchError(
          `${scope.applicationId}/${scope.tenantId}/${scope.principal.id}`,
          `${probeScope.applicationId ?? "null"}/${probeScope.tenantId ?? "null"}/${probeScope.principalId ?? "null"}`,
        );
      }

      if (this.#options.commitBoundaryValidator) {
        try {
          await this.#options.commitBoundaryValidator.assertAuthorizedBeforeCommit({
            scope,
            client,
            ...(fenceSnapshot
              ? {
                  expectedAuthorityEpoch: fenceSnapshot.authorityEpoch,
                  expectedMembershipVersion: fenceSnapshot.membershipVersion,
                }
              : {}),
          });
        } catch (error) {
          const rolledBack = await safeRollback(client, !!onSettlement);
          if (rolledBack && !commitAttempted) acknowledged = "ROLLED_BACK";
          settled = true;
          destroy = true;
          throw error;
        }
      }

      commitAttempted = true;
      const receipt=await client.query("COMMIT");
      if(onSettlement&&receipt.command!=="COMMIT"){
        if(receipt.command==="ROLLBACK"){acknowledged="ROLLED_BACK";settled=true;}
        throw new TenantTransactionError("COMMIT acknowledgment unavailable or rolled back");
      }
      acknowledged="COMMITTED";
      settled = true;
      return result;
    } catch (error) {
      if (
        error instanceof TenantRoleSwitchError ||
        error instanceof TenantContextMismatchError
      ) {
        destroy = true;
      }
      // Never rely on the rollback flag to decide whether ROLLBACK ran: a
      // nested scope switch or caught inner failure sets that flag without
      // touching the connection.
      if (!settled) {
        if (state.inFlight > 0) {
          // An escaped query is still using the connection; ROLLBACK would
          // queue behind it, so destroy the connection instead.
          destroy = true;
        } else {
          const rolledBack = await safeRollback(client,!!onSettlement);
          if(rolledBack&&!commitAttempted)acknowledged="ROLLED_BACK";
          // Destroy when the transaction outcome is unknown (ROLLBACK failed
          // or COMMIT already failed).
          if (!rolledBack || commitAttempted) {
            destroy = true;
          }
        }
      }
      throw error;
    } finally {
      client.release(destroy);
      // Report only an acknowledged terminal result after actual pool release.
      // A failed COMMIT, escaped SQL or failed release reports no settlement.
      if(acknowledged)onSettlement?.(acknowledged);
    }
  }
}

async function applyTenantContext(
  client: Queryable,
  scope: VerifiedScope,
  expectedDatabaseRole: string | undefined,
  installationId: InstallationId | undefined,
): Promise<TransactionIdentity> {
  const session = await client.query<{
    application_id: string | null;
    installation_id: string | null;
    tenant_id: string | null;
    principal_id: string | null;
    current_user: string;
    session_user: string;
    current_user_is_superuser: boolean;
    current_user_bypasses_rls: boolean;
    session_user_has_privileged_role: boolean;
  }>(
    `SELECT
       current_setting('vibress.application_id', true) AS application_id,
       current_setting('vibress.installation_id', true) AS installation_id,
       current_setting('vibress.tenant_id', true) AS tenant_id,
       current_setting('vibress.principal_id', true) AS principal_id,
       current_user AS current_user,
       session_user AS session_user,
       COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), TRUE) AS current_user_is_superuser,
       COALESCE((SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user), TRUE) AS current_user_bypasses_rls,
       EXISTS (
         SELECT 1 FROM pg_roles AS elevated
         WHERE (elevated.rolsuper OR elevated.rolbypassrls)
           AND pg_has_role(session_user, elevated.rolname, 'MEMBER')
        ) AS session_user_has_privileged_role`,
  );
  const sessionRow = session.rows[0];
  if (
    !sessionRow ||
    (sessionRow.application_id !== null && sessionRow.application_id !== "") ||
    (sessionRow.installation_id !== null && sessionRow.installation_id !== "") ||
    (sessionRow.tenant_id !== null && sessionRow.tenant_id !== "") ||
    (sessionRow.principal_id !== null && sessionRow.principal_id !== "")
  ) {
    throw new TenantContextMismatchError(
      "empty pooled tenant context",
      `${sessionRow?.application_id ?? "null"}/${sessionRow?.installation_id ?? "null"}/${sessionRow?.tenant_id ?? "null"}/${sessionRow?.principal_id ?? "null"}`,
    );
  }
  if (
    sessionRow.current_user !== sessionRow.session_user ||
    (expectedDatabaseRole !== undefined &&
      (sessionRow.current_user !== expectedDatabaseRole ||
        sessionRow.session_user !== expectedDatabaseRole)) ||
    sessionRow.current_user_is_superuser ||
    sessionRow.current_user_bypasses_rls ||
    sessionRow.session_user_has_privileged_role
  ) {
    throw new TenantRoleSwitchError(
      "scoped runtime connection must use the expected non-privileged database role",
    );
  }

  const applied = await client.query<{
    application_id: string;
    installation_id: string;
    tenant_id: string;
    principal_id: string;
  }>(
    `SELECT
       set_config('vibress.application_id', $1, true) AS application_id,
       set_config('vibress.installation_id', $2, true) AS installation_id,
       set_config('vibress.tenant_id', $3, true) AS tenant_id,
       set_config('vibress.principal_id', $4, true) AS principal_id`,
    [scope.applicationId, installationId ?? "", scope.tenantId, scope.principal.id],
  );
  const row = applied.rows[0];
  if (
    !row ||
    row.application_id !== scope.applicationId ||
    row.installation_id !== (installationId ?? "") ||
    row.tenant_id !== scope.tenantId ||
    row.principal_id !== scope.principal.id
  ) {
    throw new TenantContextMismatchError(
      `${scope.applicationId}/${installationId ?? ""}/${scope.tenantId}/${scope.principal.id}`,
      `${row?.application_id ?? "null"}/${row?.installation_id ?? "null"}/${row?.tenant_id ?? "null"}/${row?.principal_id ?? "null"}`,
    );
  }
  return {
    currentUser: sessionRow.current_user,
    sessionUser: sessionRow.session_user,
    currentUserIsSuperuser: sessionRow.current_user_is_superuser,
    currentUserBypassesRls: sessionRow.current_user_bypasses_rls,
    sessionUserHasPrivilegedRole: sessionRow.session_user_has_privileged_role,
  };
}

async function safeRollback(client: Queryable,strict=false): Promise<boolean> {
  try {
    const result=await client.query("ROLLBACK");
    return !strict||result.command==="ROLLBACK";
  } catch {
    // The connection may already be unusable; the caller destroys it.
    return false;
  }
}
