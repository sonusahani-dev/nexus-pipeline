# Owner / lead review checklist (task 3.5)

The labels of this corpus were assigned by the implementer from the known root cause of the demo code (as in S-7). The owner or lead must review this
sample of 20 events (picked with a fixed-seed PRNG, seed 20261118, so the list is reproducible). For each line: does the label (expected group) match the real root cause
of the code path named in the stack? Tick the box, or write the correction next to it.

| OK | case id | error type | stack top frame | expected group | known limitation |
|----|---------|------------|-----------------|----------------|------------------|
| [ ] | db-failures.undefined-column-EU | RepositoryError | top: tools/failure-lab-capture/services/orders-db/repo.mjs:44 Module.listOrdersByRegion / first in-app: tools/failure-lab-capture/services/orders-db/repo.mjs:44 Module.listOrdersByRegion | db.undefined-column | no |
| [ ] | db-failures.search-syntax-1 | RepositoryError | top: tools/failure-lab-capture/services/orders-db/repo.mjs:59 Module.searchOrders / first in-app: tools/failure-lab-capture/services/orders-db/repo.mjs:59 Module.searchOrders | db.search-syntax | no |
| [ ] | db-failures.raw-search-syntax-0 | error | top: node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/client.js:694 <anonymous> / first in-app: tools/failure-lab-capture/lib/harness.mjs:70 async captureCase | db.raw-search-syntax | over_merge |
| [ ] | http-failures.inventory-500-sku-101 | UpstreamError | top: tools/failure-lab-capture/services/http-gateway/upstream.mjs:15 Module.fetchInventory / first in-app: tools/failure-lab-capture/services/http-gateway/upstream.mjs:15 Module.fetchInventory | http.inventory-5xx | no |
| [ ] | http-failures.fetch-refused-0 | TypeError | (no frames) | http.fetch-refused | no |
| [ ] | http-failures.fetch-refused-1 | TypeError | (no frames) | http.fetch-refused | no |
| [ ] | http-failures.fetch-refused-2 | TypeError | (no frames) | http.fetch-refused | no |
| [ ] | json-parse-failures.webhook-1 | SyntaxError | top: <anonymous>:? JSON.parse / first in-app: tools/failure-lab-capture/services/ingest-parser/parsers.mjs:8 Module.parseWebhookBody | json.webhook-body | no |
| [ ] | json-parse-failures.webhook-3 | SyntaxError | top: <anonymous>:? JSON.parse / first in-app: tools/failure-lab-capture/services/ingest-parser/parsers.mjs:8 Module.parseWebhookBody | json.webhook-body | no |
| [ ] | json-parse-failures.webhook-4 | SyntaxError | top: <anonymous>:? JSON.parse / first in-app: tools/failure-lab-capture/services/ingest-parser/parsers.mjs:8 Module.parseWebhookBody | json.webhook-body | no |
| [ ] | json-parse-failures.config-0 | SyntaxError | top: <anonymous>:? JSON.parse / first in-app: tools/failure-lab-capture/services/ingest-parser/parsers.mjs:13 Module.parseConfigBlob | json.config-blob | no |
| [ ] | json-parse-failures.config-1 | SyntaxError | top: <anonymous>:? JSON.parse / first in-app: tools/failure-lab-capture/services/ingest-parser/parsers.mjs:13 Module.parseConfigBlob | json.config-blob | no |
| [ ] | json-parse-failures.config-2 | SyntaxError | top: <anonymous>:? JSON.parse / first in-app: tools/failure-lab-capture/services/ingest-parser/parsers.mjs:13 Module.parseConfigBlob | json.config-blob | no |
| [ ] | type-range-failures.customer-profile-11 | TypeError | top: tools/failure-lab-capture/services/catalog-core/format.mjs:8 Module.formatCustomer / first in-app: tools/failure-lab-capture/services/catalog-core/format.mjs:8 Module.formatCustomer | core.customer-profile | no |
| [ ] | type-range-failures.badge-avatar-21 | TypeError | top: tools/failure-lab-capture/services/catalog-core/format.mjs:15 Module.renderBadge / first in-app: tools/failure-lab-capture/services/catalog-core/format.mjs:15 Module.renderBadge | core.badge-avatar | no |
| [ ] | type-range-failures.hook-search | TypeError | top: tools/failure-lab-capture/services/catalog-core/format.mjs:22 Module.runHook / first in-app: tools/failure-lab-capture/services/catalog-core/format.mjs:22 Module.runHook | core.hook-not-function | no |
| [ ] | type-range-failures.repeat-0 | RangeError | top: <anonymous>:? String.repeat / first in-app: tools/failure-lab-capture/services/catalog-core/format.mjs:57 Module.padLabel | core.repeat-count | no |
| [ ] | fs-failures.tail-manifest-1 | Error | top: node:internal/fs/promises:556 async readFileHandle / first in-app: tools/failure-lab-capture/lib/harness.mjs:70 async captureCase | fs.tail-manifest-eisdir | no |
| [ ] | domain-failures.card-declined-o-11 | PaymentDeclinedError | top: tools/failure-lab-capture/services/checkout/payment.mjs:11 chargeCard / first in-app: tools/failure-lab-capture/services/checkout/payment.mjs:11 chargeCard | domain.card-declined | no |
| [ ] | domain-failures.stock-sku-3 | InventoryError | top: tools/failure-lab-capture/services/checkout/payment.mjs:17 reserveStock / first in-app: tools/failure-lab-capture/services/checkout/payment.mjs:17 reserveStock | domain.out-of-stock | no |

Reviewer: ______________________   Date: ______________   Result (all agree / corrections): ______________________

## Reviewer notes (hand-added 19 November 2026; capture.mjs regenerates the table above and would drop this section)

The "known limitation" column marks only ONE side of each fingerprint collision. Rows below are labeled "no" but share their fingerprint with a differently labeled event (the colliding partner is the one marked). Their labels are still believed correct by root cause; the fingerprinter cannot tell the pairs apart.

| Row | case id | shares a fingerprint with |
|-----|---------|---------------------------|
| 3 | db-failures.raw-search-syntax-0 (marked over_merge) | db.raw-undefined-column (raw-undefined-column-EU, -APAC). The event's PostgreSQL error is 42703 column "abc" does not exist, not a 42601 syntax error; the label rests on the source-code defect (unquoted term, repo.mjs:65). |
| 5-7 | http-failures.fetch-refused-0..2 | http.fetch-dns (fetch-dns-0, -1). Both are frameless "fetch failed"; the cause chain (ECONNREFUSED vs ENOTFOUND) is not read by fingerprint v1. |
| 15 | type-range-failures.badge-avatar-21 | core.badge-theme (badge-theme-31, -32): same function, different lines (v1 ignores line numbers). |
| 18 | fs-failures.tail-manifest-1 | fs.tail-template-enoent (tail-template-welcome, -digest): un-awaited return of a promise leaves no function-specific in-app frame. |

Also not in the sample: async.retry-timer vs async.heartbeat-timer (same inferred callback name) and the domain.card-declined reorder over-split (same label split by caller frames).
Figures: 144 of 156 events gated; 127 of 156 collision-free (both sides of every collision counted). Only these 20 events are presented for owner review; the other 136 labels have not been independently reviewed.
