# M03 D-02 — Frozen Operator PITR Verification

Existing synthetic PG16 PITR drill: 9/9 PASS. Frozen operator `a49d0379` source inspected; it requires registry, canonical plan, P06 authority, recovery epoch, dedicated session and journal tables that do not exist in the synthetic schema. Exact blocker and minimum test-only integration are recorded in `M03-D02-FROZEN-OPERATOR-BLOCKER.md`. No claim of D-02 closure; no frozen source modified.

## `readiness/production-go`: disposable operator evidence

The earlier frozen operator and the test-only experimental installer are not interchangeable. The latter now anchors an operation, signed approval digest, expected row/receipt/progress digests and PostgreSQL transaction identity before mutation. A fenced observer on the original postmaster and timeline can attribute a lost COMMIT response using `pg_xact_status`, exact receipt and progress, and the selected rows. Recovery requires an administrative signature bound to the current ledger head; it does not grant admission. An unanchored ledger tail is refused, not repaired automatically. See `LOCAL-VERIFICATION-REGISTER.json` for exact tested commits, limits, and the independent verdict.

The physical restore observes a checkpoint issued after the uncertain commit was resolved on the original primary. Retained state can be historically reattested but stays pending; rewound or drifted state cannot be reattested. Neither result is an executable forward-fix.

### Remaining forward-fix boundary (not implemented)

- Prove the restored branch descends from the anchored original lineage using authenticated backup/WAL evidence, including the named target and fork position. A larger PostgreSQL timeline number is insufficient.
- Retain the original committed outcome in the ledger. A fresh, expiring authorization must bind the pending intent, current external head, fresh epoch, restore lineage, physical plan and catalog, exact tenant/field/row set and expected pre/post checksums. Allow only a newly identified bounded corrective operation, not the original receipt or a destructive replay.
- A single scoped row digest is not evidence that unrelated data was untouched. Bind a signed digest of unchanged data and journals from the original checkpoint, excluding only the declared field on the exact row IDs and the corresponding receipt/target delta. Verify that projection, the exact prior progress, and the restored schema under a fence before any write; verify the projection again with the new row, receipt, counter and epoch after the write.
- Use the same pre-COMMIT external admission pattern for the corrective operation, with a separate idempotency key and journal. If DB COMMIT or ledger/anchor persistence is uncertain, remain fenced and require new authenticated observation. Exercise failures before and after each durability boundary, revocation, duplicate submission and preservation of unrelated rows on owned PG16. No normal admission or production execution is implied.
