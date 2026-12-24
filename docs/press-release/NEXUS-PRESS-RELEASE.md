# Introducing NEXUS: Production Incident Intelligence Built for Real Engineering Teams

Every on-call engineer knows the drill when production goes sideways. You open one tab for error tracking, another for logs, a third for infrastructure metrics, and then you dig through recent CI/CD runs trying to figure out which deploy actually broke things. By the time you piece the timeline together, your users have already felt the impact.

We built **NEXUS** to end that guesswork.

NEXUS is a multi-tenant AI production incident intelligence platform designed to detect abnormal behavior, connect the dots across services and recent releases, and surface concrete, verifiable evidence so engineers can fix root causes fast.

---

## What NEXUS Does and How It Works

Under the hood, NEXUS runs as a modular monolith with a dedicated worker process (NestJS API and Worker, a Next.js dashboard, and PostgreSQL paired with `pg-boss` for durable background jobs). Here is how a single failure moves through the system:

1. **Zero-Trust Ingestion:** Applications report exceptions, logs, metrics, and deployment events using our lightweight Node.js SDK (`@nexus-monitor/node`), standard **OTLP/HTTP** exporters, or CI hooks. Every incoming request is authenticated via a project API key, and your organization, project, and environment are derived directly from that credential on the server.
2. **Durable by Default:** When an event batch arrives, NEXUS validates it, checks rate limits and quotas, stores the raw request, and queues a background job inside the **same PostgreSQL transaction**. Returning `202 Accepted` means the data is safely committed, with idempotent retries and 72-hour replay if anything downstream needs a second pass.
3. **Noise Reduction and Deterministic Correlation:** Raw exceptions are normalized into deterministic fingerprints so identical errors group together cleanly. Fast-path and scheduled rules evaluate thresholds in the background, while our deterministic correlator links related failures using trace IDs, one-hop service dependencies, and recent deployment events.
4. **Evidence Before Conclusions:** Alerts go out through SSRF-checked, HMAC-signed webhooks and email. When AI investigation runs, it works strictly from redacted evidence packs, keeping observed facts, hypotheses, and human-approved actions clearly separated.

---

## Why It Matters: Benefits, Speed, and Lower Complexity

The biggest cost in an outage isn't the fix itself; it's the time spent searching for what changed. NEXUS cuts down both investigation time and operational overhead:

- **Thousands of alerts become one clear issue:** Error fingerprinting collapses repetitive stack traces into a single `error_group` with occurrence counts and release history.
- **No slow polling loops:** Writing an error group triggers a fast-path rule check inside the same tenant transaction, catching spikes right away instead of waiting for heavy full-table scans.
- **Predictable log queries at scale:** Log pagination relies on HMAC-bound keyset cursors rather than `OFFSET` scans, keeping query performance steady as data grows.
- **Cross-service context without manual grepping:** Deterministic trace and dependency correlation connects upstream errors to downstream symptoms automatically.

---

## Raising the Bar on Code Quality

NEXUS doesn't just monitor production; it enforces cleaner engineering habits across the codebase:

- **Strict module boundaries:** CI checks imports against an allowed-dependency matrix (`dependency-cruiser`), stopping tight coupling and circular imports before they ever merge.
- **Release-aware debugging:** Every error group tracks `first_seen_release` and `last_seen_release`, making it obvious which commit introduced a bug or triggered a regression.
- **Measured with a real Failure Lab:** Instead of guessing whether detection works, we test against seeded, hand-labeled failure scenarios and real SDK error fixtures in `apps/failure-lab` and `tools/failure-lab-capture`.
- **Verified multi-tenant isolation:** PostgreSQL Row-Level Security (`withTenant`) and server-side RBAC are backed by automated route-by-role test matrices.

---

## Keeping Production Safe and Resilient

Monitoring should never become the reason your app slows down or crashes. NEXUS is engineered to protect live traffic:

- **Non-blocking telemetry:** Host applications get an immediate `202` once the batch is committed; rule evaluation, correlation, and AI synthesis happen completely off the request path.
- **Built-in blast-radius limits:** Per-project rate limits, overload admission control, and a 500-series-per-project metric cap stop a noisy service from overwhelming the database.
- **Graceful fault isolation:** Corrupt or unsupported payloads are quarantined as `PoisonError`s without taking down worker queues, and time-series cleanup uses `DETACH PARTITION ... CONCURRENTLY` with a `lock_timeout` so maintenance never locks live queries.
- **Catching bad deploys early:** Tying error spikes and regressions directly to deployment events helps teams spot faulty releases and roll back before a minor bug turns into a full outage.

---

*Built with Node.js, TypeScript, NestJS, Next.js, PostgreSQL, pg-boss, Drizzle ORM, and OpenTelemetry.*
