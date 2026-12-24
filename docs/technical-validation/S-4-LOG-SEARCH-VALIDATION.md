# S-4: Log Search Validation (evidence only)

**Status: EVIDENCE COMPLETE, NO DECISION.** This document reports measurements against the FD-4 proposed thresholds (docs/PHASE3-IMPLEMENTATION-PLAN.md section 2.4 FD-4, Part B B1.5). It does **not** recommend a search or index architecture; the owner decides in task 3.4a. T0, T1 and T2 are candidates, not choices.

## Headline facts (read first)

1. **With the planned tenant RLS (ENABLE + FORCE, policy `organization_id = current_setting('app.org_id')`), the planner did not use a `message` GIN index for `ILIKE` (T1) or for `to_tsvector(...) @@ ...` (T2) in any measured query.** The operator functions (`texticlike`, `ts_match_vq`, `jsonb_contains`) are not `LEAKPROOF`; a non-leakproof qual cannot become an index condition on a relation with RLS security quals. Isolated proof in `results/rls-planner.json`: RLS off and RLS `USING (true)` use the GIN index (3 ms); the planned policy does not (505 ms trigram, 3,335 ms tsvector over 300k rows). Consequence: in the planned configuration T1 gives no latency benefit over T0 (it only adds storage and ingest cost), and T2 is **worse** than T0 for rare terms (to_tsvector computed per row, timeouts). The numbers for "RLS on" below are the production-faithful ones; the "RLS off" tables are an explicit **control** (owner exempt via `NO FORCE` on the scratch table), they show what the indexes can do if the planner may use them. Whether any workaround exists (for example a `LEAKPROOF` wrapper, which needs a superuser) was **not tested**.
2. With the planner able to use the index (control), both GIN candidates answer text queries in single-digit to tens of milliseconds at 1M and 5M rows.
3. T0 (bounded scan) at 1M rows per 24 h is about 0.5 to 1.2 s for text queries; at 5M over 7 days a 7-day unnarrowed text scan is about 2 to 3.7 s (p95), no 5 s timeouts.
4. All storage figures are far below the proposed 2 GB per 1M rows (about 0.56 to 0.81 GB per 1M including all indexes).

## Environment and limitations

| Item | Value |
|---|---|
| Host | Windows 11, Intel i5-10310U (8 logical CPUs), 15.8 GB RAM (node `os`) |
| PostgreSQL | 17.12 (docker `postgres:17`, container `nexus-postgres`, localhost:55432), db collation `en_US.utf8`, timezone UTC |
| Settings | shared_buffers 163848 kB (about 160 MB), work_mem 4 MB, maintenance_work_mem 64 MB (256 MB set per session for index builds), effective_cache_size about 5 GB, max_parallel_workers_per_gather 2, fsync on, synchronous_commit on, jit on, autovacuum on, gin_pending_list_limit 4 MB, max_wal_size 1 GB, random_page_cost 4 |
| Docker limits | not set on the container (`HostConfig.Memory` = 0, `NanoCpus` = 0), the Docker VM exposes about 7.8 GB RAM and 8 CPUs; **actual limits and the disk type are unknown** |
| Driver | node 24.16, `pg` 8.23, one connection per measurement, `statement_timeout = 5 s` inside the tenant transaction, RLS tenant context via `set_config('app.org_id', ..., true)` |
| Role | `nexus_owner` (not superuser, not BYPASSRLS); RLS FORCE applies to it, so the RLS results are valid for the planned runtime roles in kind |

Limitations (all results): single local container on a laptop, synthetic data, **other agents used the same PostgreSQL concurrently** (3 to 5 other sessions, other active sessions were 0 at the sampled moments; spikes in build times, for example T1 1M builds 48 s to 102 s, show shared-machine noise), index sets were measured **sequentially, not interleaved**, no drift control run, no replication or WAL shipping, no autovacuum tuning, not a production-like machine. Average message length is only about 65 bytes (max 442), shorter than many real logs, so GIN sizes and scan costs for real data are probably higher. Percentiles use nearest-rank over n = 5 to 20 repetitions (n per cell is in the tables of the raw JSON; n = 20 light shapes, 10 medium, 5 heavy at 5M); **p95 and p99 over n = 10 are effectively the maximum**.

Reduced scale record: the 5M variant omitted the primary key and the dedup unique index (not used by the 10 read shapes) to stay near the 3 GB disk cap; the 5M btrees were REINDEXed (fresh size), see storage.

## Dataset

Scratch schema `s4_logsearch` (dropped at the end), partitioned `log_records` shaped like the plan (id, organization_id, project_id, environment_id, service_id, event_id, occurred_at (partition key), received_at, severity, message, body (8 percent non-null), logger, trace_id (70 percent), span_id, attributes jsonb), 7 daily UTC partitions, RLS enabled and forced with a tenant SELECT policy. Btrees: pk `(occurred_at, id)`, dedup unique `(organization_id, project_id, event_id, occurred_at)`, `(org, project, env, occurred_at desc, id desc)`, `(org, project, service, occurred_at desc, id desc)`, `(org, trace_id) where trace_id is not null`. The plan's partial severity index was not created. Not modelled: `release`, `flags`, `ingest_request_id`, foreign keys.

- Orgs 80/15/5 percent; the queried tenant is the largest (org-1, project 1 = 90 percent of org, env prod = 80 percent), about 58 percent of all rows (a worst case for a tenant). The small tenant (org-3, 5 percent) is also measured.
- 20 services per org, Zipf(1) skew (top service 28 percent). Severities: debug 15, info 62, warn 15, error 7.5, fatal 0.5 percent.
- Messages: access lines, key=value request lines with 12-hex request ids, job lines, SQL, slow-query, retry, rate-limit, error lines including multi-line Node stack-like messages (about 440 B), `card_declined` payments, constraint violations, OOM. Term frequencies in the tested tenant window: `timeout` about 6 percent (common), `card_declined` about 1.3 percent (medium), one request id = 1 row (rare), `ETIMEDOUT`, `ECONNRESET` about 1 percent.
- **1M variant:** 1,000,000 rows in the last 24 h (2 UTC partitions). **5M variant:** plus 4,000,000 rows over the five older days (7 partitions, 24 h window still holds 1M rows).
- Generated with SQL `generate_series` in 250k-row chunks (1M in 46 s; 4M in 225 s with btrees), chronological physical order, `ANALYZE` before measuring.

## Candidate index sets

T0 no message index. T1 `CREATE INDEX ... USING gin (message gin_trgm_ops)` (pg_trgm 1.6 was **creatable by `nexus_owner`** as a trusted extension: `CREATE EXTENSION pg_trgm SCHEMA s4_logsearch` succeeded). T2 `GIN (to_tsvector('simple', message))` on the parent (expression index; the stored generated column variant was measured for ingest and storage only, see below). Both GIN indexes were created on the partitioned parent (one GIN per partition).

## Query latency (ms, p50 / p95 / p99; TO = statements cancelled by the 5 s timeout, counted as 5000)

Window 24 h unless stated, newest 101 (100 for latest), keyset order `(occurred_at desc, id desc)`, tenant org-1 / project / prod unless "small tenant". T2 uses `to_tsvector('simple', message) @@ plainto_tsquery('simple', $n)`; T0/T1 use `message ILIKE $n ESCAPE '\'` with escaped wildcards.

### 1M rows, RLS on (as planned) — `results/queries-1m.json`

| Shape | T0 | T1 | T2 |
|---|---|---|---|
| s01 service + level=error 24 h | 4.6 / 6.1 / 6.1 | 8.7 / 17.1 / 37.8 | 7.6 / 19.0 / 40.3 |
| s02 text common 24 h (`timeout`) | 715 / 1226 / 1226 | 1235 / 1914 / 1914 | 67 / 104 / 105 |
| s02b text common + service + level 24 h | 209 / 341 / 375 | 506 / 641 / 641 | 25 / 31 / 37 |
| s02s text common 24 h, small tenant | 6.6 / 9.1 / 9.6 | 19 / 32 / 34 | 105 / 117 / 130 |
| s03 text rare 24 h (request id) | 549 / 757 / 757 | 2104 / **37886** / 37886 (see note) | 5000 / 5000 / 5000 (TO 6/6) |
| s04 text medium 7 d (`card_declined`) | 739 / 1141 / 1141 | 1736 / 2008 / 2008 | 5000 (TO 6/6) |
| s04b text rare 7 d | 560 / 1675 / 1675 | 1096 / 1546 / 1546 | 5000 (TO 6/6) |
| s05 trace id 7 d | 2.2 / 2.5 / 2.8 | 3.4 / 4.6 / 4.7 | 4.6 / 10 / 15 |
| s06a attr `@>` enterprise (5 percent) | 3.4 / 4.0 / 4.1 | 6.4 / 8.0 / 8.6 | 9.2 / 17 / 20 |
| s06b attr rare build value | 427 / 732 / 732 | 1034 / 1782 / 1782 | 1926 / 2116 / 2116 |
| s07a deep page 5 structured | 1.7 / 2.0 / 2.9 | 4.2 / 4.7 / 4.7 | 4.6 / 6.6 / 8.2 |
| s07b deep page 5 text common | 569 / 972 / 972 | 1053 / 1319 / 1319 | 68 / 86 / 91 |
| s08a histogram 24 h (120 buckets x severity) | 408 / 683 / 683 | 535 / 958 / 958 | 1053 / 1286 / 1286 |
| s08b histogram + text common | 694 / 1378 / 1378 | 1079 / 1452 / 1452 | 5000 (TO 6/6) |
| s09 latest 100 | 3.1 / 4.0 / 4.0 | 4.1 / 4.4 / 4.5 | 4.4 / 7.7 / 10.5 |
| s10a count(*) 24 h | 197 / 232 / 232 | 214 / 268 / 268 | 306 / 333 / 333 |
| s10b count + text common | 972 / 1152 / 1152 | 1266 / 1511 / 1511 | 5000 (TO 6/6) |

Note on T1 s03: one repetition took 37.9 s on the client clock although `statement_timeout` was 5 s and no timeout was recorded. A separate cancellation test (below) cancelled at 150 ms as configured. The outlier is **unexplained** (possible host stall); it dominates that cell's p95/p99 and was not reproduced in the 5M run (p95 618 ms). Treat that cell as invalid evidence for the p95 threshold rather than as proof of a defect.

### 1M rows, RLS off (control; T1 and T2 only) — `results/queries-1m-norls.json`

| Shape | T1 | T2 |
|---|---|---|
| s01 | 6.0 / 8.0 / 10.6 | 8.1 / 13.5 / 24.7 |
| s02 text common 24 h | 14.9 / 18.9 / 22.1 | 55 / 73 / 79 |
| s02b | 15.8 / 25.9 / 26.8 | 21.6 / 27.8 / 32.2 |
| s02s small tenant | 12.9 / 27.7 / 28.0 | 56 / 66 / 77 |
| s03 text rare 24 h | 5.0 / 6.5 / 6.7 | 3.8 / 5.0 / 5.0 |
| s04 text medium 7 d | 44 / 57 / 60 | 89 / 271 / 271 |
| s04b text rare 7 d | 6.4 / 7.3 / 7.7 | 5.1 / 7.9 / 16.5 |
| s05 trace | 3.5 / 4.3 / 4.4 | 4.3 / 5.4 / 5.5 |
| s06a attr enterprise | 6.3 / 7.6 / 7.9 | 9.6 / 13 / 19 |
| s06b attr rare | 1403 / 1859 / 1859 | 1661 / 2064 / 2064 |
| s07a / s07b | 4.7 / 5.0 / 6.8 ; 19.6 / 32.7 / 36.5 | 4.5 / 4.8 / 5.0 ; 42 / 74 / 79 |
| s08a / s08b histogram | 872 / 1030 / 1030 ; 820 / 1421 / 1421 | 697 / 878 / 878 ; 446 / 660 / 660 |
| s09 | 4.4 / 5.2 / 5.2 | 4.1 / 4.7 / 7.4 |
| s10a / s10b | 266 / 344 / 344 ; 742 / 1133 / 1133 | 212 / 246 / 246 ; 426 / 561 / 561 |

### 5M rows over 7 days, RLS on (as planned) — `results/queries-5m.json` (pk and dedup indexes omitted at this scale)

| Shape | T0 | T1 | T2 |
|---|---|---|---|
| s01 | 4.3 / 5.4 / 7.9 | 3.0 / 4.2 / 4.8 | 2.9 / 4.8 / 5.3 |
| s02 text common 24 h | 688 / 926 / 926 | 521 / 581 / 581 | 15 / 18 / 21 |
| s02b | 287 / 408 / 479 | 203 / 232 / 241 | 8.4 / 12 / 23 |
| s02s small tenant | 9.5 / 10.5 / 12.3 | 5.7 / 6.3 / 6.3 | 19 / 26 / 28 |
| s03 text rare 24 h | 659 / 773 / 773 | 534 / 618 / 618 | 2944 / 3209 / 3209 |
| s04 text medium 7 d | 2846 / 3746 / 3746 | 2073 / 2408 / 2408 | 91 / 124 / 140 |
| s04b text rare 7 d | 2990 / 3644 / 3644 | 2382 / 2768 / 2768 | 5000 (TO 6/6) |
| s05 trace | 2.5 / 3.2 / 3.6 | 2.0 / 2.2 / 2.3 | 3.0 / 3.5 / 6.3 |
| s06a / s06b attr | 3.5 / 4.1 / 4.2 ; 384 / 487 / 487 | 3.0 / 3.9 / 4.6 ; 347 / 399 / 399 | 4.3 / 5.8 / 6.5 ; 597 / 914 / 914 |
| s07a / s07b | 2.1 / 2.6 / 2.9 ; 556 / 1068 / 1068 | 2.3 / 2.8 / 2.9 ; 517 / 562 / 562 | 2.4 / 3.3 / 3.7 ; 23 / 38 / 60 |
| s08a / s08b | 472 / 553 / 553 ; 493 / 616 / 616 | 434 / 530 / 530 ; 493 / 547 / 547 | 786 / 1151 / 1151 ; 5000 (TO 3/6) |
| s09 | 1.9 / 2.0 / 2.1 | 1.9 / 2.0 / 2.0 | 2.8 / 3.3 / 3.7 |
| s10a / s10b | 83 / 105 / 141 ; 484 / 547 / 547 | 87 / 121 / 150 ; 461 / 605 / 605 | 126 / 157 / 160 ; 3090 / 3993 / 3993 |

(At 5M the T0 and T1 24 h text plans used the ordered `(org, project, env, occurred_at desc)` btree with the text filter, 500 to 540 ms, because the pk index was absent; at 1M they used a parallel seq scan.)

### 5M rows, RLS off (control) — `results/queries-5m-norls.json`

| Shape | T1 | T2 |
|---|---|---|
| s01 | 2.9 / 5.6 / 7.7 | 2.0 / 2.8 / 3.7 |
| s02 text common 24 h | 4.1 / 4.8 / 6.8 | 12 / 13 / 13 |
| s02b | 5.8 / 7.0 / 7.1 | 3.9 / 4.5 / 4.5 |
| s02s small tenant | 7.3 / 9.3 / 10.4 | 14 / 16 / 21 |
| s03 text rare 24 h | 4.7 / 5.5 / 6.6 | 1.4 / 1.9 / 2.1 |
| s04 text medium 7 d | 18 / 26 / 27 | 231 / 237 / 237 |
| s04b text rare 7 d | 7.7 / 8.7 / 8.8 | 1.5 / 1.7 / 1.7 |
| s05 trace | 1.6 / 2.1 / 2.2 | 1.4 / 1.6 / 2.0 |
| s06a / s06b attr | 2.5 / 2.7 / 2.8 ; 419 / 689 / 689 | 2.3 / 3.0 / 3.2 ; 296 / 335 / 335 |
| s07a / s07b | 2.0 / 2.7 / 2.8 ; 6.2 / 8.3 / 8.4 | 1.2 / 1.4 / 1.4 ; 11 / 29 / 35 |
| s08a / s08b histogram | 438 / 645 / 645 ; 290 / 414 / 427 | 377 / 450 / 450 ; 128 / 137 / 139 |
| s09 | 1.6 / 1.8 / 1.9 | 1.3 / 1.5 / 1.8 |
| s10a / s10b | 75 / 89 / 95 ; 275 / 397 / 407 | 61 / 78 / 88 ; 162 / 285 / 300 |

Attribute filters have **no index** in any candidate; the rare-attribute scan (s06b) is 0.3 to 2.1 s regardless of text index.

## Predicate forms, planner sensitivity (1M rows) — `results/correctness-forms-1m*.json`

RLS on, T0 state: the planner chose a seq scan for ILIKE text queries; forcing an ordered btree scan (`enable_seqscan=off`) was no faster (common 785 vs 674 ms p50; rare 785 vs 566 ms); `max_parallel_workers_per_gather = 0` doubled the time (about 1.2 to 1.3 s). A `strpos(lower(message), lower($1)) > 0` predicate (not index eligible) gets an ordered btree scan and is **4.9 ms for the common term** (the planner assumes a high match rate and stops after 101 matches) but 1.2 s for the rare term. The ILIKE selectivity estimate (very low) is what pushes the planner to the seq scan for the common term. A prepared statement forced to a generic plan was 1.4 to 1.7 s (T1 present, RLS on).

RLS off, T1 present: escaped `ILIKE $1 ESCAPE '\'` (2.9 ms rare, 6.2 ms common), the naive `ILIKE '%' || $1 || '%'` (2.8 / 6.2 ms, same plan but **wrong semantics for `%` `_` `\`**), case-sensitive `LIKE` (2.5 / 3.2 ms) and `~*` regex (2.7 / 6.6 ms) are index-eligible; `lower(message) LIKE lower($1)` and `strpos(...)` are not (425 to 920 ms rare). A generic (forced) plan with the GIN present was 44 ms rare and 281 ms common (bitmap plan chosen without knowing the pattern).

Short terms (RLS off, trigram index, 1M rows): `k`, `ok`, `id`, `tim`, `time`, `timeout` and a 12-hex id were 2.5 to 6.7 ms, but those terms match 4 to 18 percent of rows, so the planner stopped early on the ordered btree; **a rare short term (1 to 2 characters) was not measured on the large dataset.** On a small table `%a%` and `%ab%` produce a bitmap plan over the trigram index with no usable trigram (full index scan, pg_trgm pads only word edges, cost 41,222 for the 2-character CJK `日本` and the emoji, versus 12 to 56 for terms with trigrams). RLS on: all of them seq scan or ordered scan, 4 to 9 ms for common short terms, 625 to 766 ms for `timeout` and the rare id.

## EXPLAIN evidence (partition pruning and index use)

Full texts in `results/explain-1m.txt`, `explain-1m-norls.txt`, `explain-5m.txt`, `explain-5m-norls.txt`.

| Query (T0, 1M and 5M, identical) | Partitions scanned | Result |
|---|---|---|
| 24 h window, bound parameters, custom plan | **2 of 7** | pruned at plan time, service btree used |
| same without time predicate | **7 of 7** | all partitions planned (why the time range is mandatory) |
| 24 h window, `plan_cache_mode = force_generic_plan` | 2 scanned, **Subplans Removed: 5** | run-time pruning works for generic plans |
| 7 d window | 7 | as expected (one day may be empty) |

Index use: s01 service btree; s05 `(org, trace_id)` btree on all 7 partitions (0.2 to 0.7 ms); s09 the env/time btree. Message GIN used only in the RLS-off control (s03, s04b: `message_idx` / `to_tsvector_idx`). RLS appears in plans as an InitPlan `One-Time Filter` on each partition.

## Storage

| | 1M rows (pk + dedup + 3 btrees) | 5M rows (3 btrees, fresh REINDEX, no pk/dedup) |
|---|---|---|
| Heap per 1M | 356 MB | 356 MB |
| Btrees per 1M | 315 MB (dedup 74, env/time 91, service/time 91, pk 39, trace 20) | 202 MB (env/time 91, service/time 91, trace 20) |
| T0 total per 1M | **671 MB** | **558 MB** (total 2.79 GB) |
| T1 trigram GIN per 1M | 138 MB, total **809 MB** | 137 MB (683 MB), total **695 MB** (3.47 GB) |
| T2 tsvector GIN per 1M | 87 MB, total **758 MB** | 86 MB (431 MB), total **644 MB** (3.22 GB) |

Incrementally loaded btrees were about 1.6x larger than freshly built ones (env/time 739 MB vs 455 MB at 5M before and after `REINDEX`, 34 s). Stored generated tsvector column (T2b, separate ingest table, 300k to 1.1M rows): heap 1,125 MB (no GIN) / 1,151 MB (with GIN) after about 1.15M rows versus 906 to 1,077 MB for T0-like tables, i.e. the stored column costs about 15 to 25 percent more heap; not isolated per row. The 5M stage peaked near 3.5 GB of scratch disk (above the 3 GB guideline because of the GIN index); everything is dropped.

## Index build time (non-concurrent `CREATE INDEX` on the partitioned parent, maintenance_work_mem 256 MB)

| | 1M rows (5 runs, ms) | 5M rows (ms, RLS-on run / control run) |
|---|---|---|
| T1 trigram | 57,304 / 47,644 / 82,770 / 94,927 / 102,337 (p50 82,770); control 83,861 | 125,463 / 172,437 |
| T2 tsvector | 93,600 / 88,480 / 58,400 / 44,454 / 55,405 (p50 58,400); control 65,019 | 100,348 / 83,777 |

The wide spread is shared-machine noise (single run at 5M, 2 runs only). At 300k rows (ingest harness): T1 7 to 29 s, T2 4 to 16 s.

## Ingest throughput (worker-style inserts) — `results/ingest.json`

Batches of 100 rows, multi-row `VALUES` with 1,400 bind parameters, `ON CONFLICT (organization_id, project_id, event_id, occurred_at) DO NOTHING` (3 percent duplicates), autocommit per batch, 300k prefilled rows, GIN created on the leaf partition. 5 repetitions per set (steady 200 events/s for 15 s; saturation 8 s with 1 and with 4 connections; 100k-row `INSERT ... SELECT` bulk). Each set started from the same prefill; the partition grows to about 1.0 to 1.15M rows during the sets. Sets ran sequentially and are **not interleaved** (see noise).

| Set | steady 200/s achieved (ev/s) | steady batch p95 (ms) | sat 1 conn (ev/s, p50 and range) | sat 4 conn (ev/s) | bulk 100k (rows/s) | msg index at end |
|---|---|---|---|---|---|---|
| T0 none | 205.8 | 88.9 | 1435 (1399-1525) | 5261 (5024-5602) | 6939 | 0 |
| T1 trigram, fastupdate on | 206.0 | 96.9 | 1311 (1227-1535) | 4755 (4681-5648) | 4924 | 157 MB |
| T1 trigram, fastupdate off | 205.8 | 137.6 | 1073 (974-1794) | 3265 (2465-4664) | 1737 | 144 MB |
| T2 tsvector expr, fastupdate on | 205.8 | 78.6 | 1493 (1287-1689) | 5663 (4057-6316) | 7560 | 62 MB |
| T2 tsvector expr, fastupdate off | 205.9 | 91.8 | 1397 (1307-1607) | 5160 (4464-6009) | 5685 | 57 MB |
| T2b0 generated tsvector column, no index | 205.9 | 67.1 | 1709 (1653-1745) | 6986 (6527-7186) | 18513 | 0 |
| T2b generated column + GIN | 205.9 | 70.6 | 1682 (1469-1743) | 5898 (5779-6619) | 11009 | 65 MB |

Reading: 200 events/s was sustained by every set (achieved 205.7 to 206.1, max schedule lag 0 ms). Relative saturation drops against T0 (4 connections): T1 -9.6 percent, T1 fastupdate off -38 percent, T2 +8 percent (noise), T2 fastupdate off -2 percent; T2b against its own baseline T2b0 -16 percent. Bulk: T1 -29 percent, T1 fastupdate off -75 percent, T2b -41 percent vs T2b0. **Noise warning:** T0 bulk was 6.9k rows/s while T2b0 (no index, more work per row) reached 18.5k rows/s, so absolute cross-set comparisons are confounded by machine load; only within-set ranges and gross effects (fastupdate off on trigram) are reliable.

GIN pending list (fastupdate on, default 4 MB limit): right after a burst a rare-term query took 8.7 ms (T1) and 3.9 ms (T2) versus 2.8 ms and 1.9 ms after `gin_clean_pending_list` (cleaning 512 / 224 pages took 148 / 96 ms). With fastupdate off, 0 pending pages in every repetition but slower inserts (above). Measured with an unrestricted (RLS-free) scratch table.

## Partition detach and drop with GIN — `results/detach.json`

5 populated partitions per variant, 150,000 rows each (126 / 153 / 140 MB), `ALTER TABLE ... DETACH PARTITION ... CONCURRENTLY` (autocommit, `lock_timeout 10 s`) then `DROP TABLE`:

| Variant | detach concurrently ms (p50, max) | drop ms (p50, max) | total p50 |
|---|---|---|---|
| T0 | 6, 7 | 41, 43 | 47 |
| T1 trigram GIN on each partition | 7, 8 | 41, 56 | 48 |
| T2 tsvector GIN | 6, 8 | 33, 43 | 38 |

No measurable GIN penalty at this size. Not measured: detach of 700k to 1M-row partitions, detach with concurrent readers or long transactions, `FINALIZE` recovery (covered by S-5).

## Correctness and safety facts — `results/correctness-small.json`

- **LIKE wildcards.** Naive `ILIKE '%' || $1 || '%'` is wrong for user text: `100%` matches `discount 1000 off`; `_` matches every row (11 of 11); `file_name` also matches `fileXname.txt`; `\temp` also matches `C:/temp`. Escaping `\`, `%`, `_` and `ESCAPE '\'` returns exactly the intended rows (1, 3, 1, 1). Quote and `DROP TABLE` text as a bind parameter is inert. A trailing lone backslash with the naive form raised **no** error in this data (`plain\` returned no rows), so it is not a reliable guard.
- **`statement_timeout` cancellation.** 5 of 5 runs of a forced slow 7-day scan with a 150 ms timeout returned SQLSTATE 57014 after 151 to 154 ms. Immediately after the error and **before** `ROLLBACK` the backend still held 48 relation locks; after `ROLLBACK` it held 0, no query remained active (no parallel workers) and the connection was reusable. (`pg_stat_activity.state` read "idle" in both samples, which is not the expected `idle in transaction (aborted)`; treat the state field as unverified.) Conclusion supported by the data: the transaction must be rolled back to release the locks.
- **pg_trgm short terms and unicode.** `show_trgm` gives 0 trigrams for a single emoji, 3 for `a`/`ab` padded (`  a`, ` a `), 4 hashed trigrams for `日本語` (en_US.utf8). For 8 unicode terms (accented lower/upper `café`/`CAFÉ`, CJK 3 and 2 characters, emoji, umlauts, Turkish dotted İ, `STRASSE`) the index scan returned the same rows as the seq scan in all 8 cases. `ILIKE '%CAFÉ%'` matches `café` (locale aware); `STRASSE` does not match `straße`. Terms without trigrams (2-character CJK, emoji, 1 to 2 characters) force a full GIN scan (very high plan cost).
- **tsvector `simple` vs substring `ILIKE`** (1M data, 24 h tenant window, no index): whole-word terms agree exactly (`timeout`, `ECONNRESET`, `ETIMEDOUT`, `card_declined`, `orders_pkey`, `connection timeout`, `payments.internal`, full request id: recall and precision 1.0). Partial matches are missed: `declin` 0 of 7,166, `conn` 28,513 of 71,641 (recall 0.40), `10.0.5` 0 of 306, 8-hex prefix of a request id 0 of 1, `duration_ms=7` 103 of 10,745 (0.01). `status=200` over-matches 58 rows (precision 0.999: AND of tokens, not a phrase). CJK substring `日本語` does not match `日本語のログ出力` (one token). `to_tsvector('english', ...)` stems (`retrying` to `retri`, `declined` to `declin`, `connecting` to `connect`), which would distort exact error terms; only the `simple` configuration was benchmarked.
- **RLS and index eligibility** (headline 1): `results/rls-planner.json`; `texticlike`, `textlike`, `texticregexeq`, `ts_match_vq`, `jsonb_contains`, `similarity_op` are not leakproof, `texteq`, `int4eq`, `uuid_eq`, `timestamptz_ge` are.

## FD-4 threshold comparison

Thresholds are the proposals in FD-4 (owner confirms). "RLS on" = planned configuration; "control" = RLS off scratch table.

| Threshold | T0 | T1 | T2 |
|---|---|---|---|
| p95 <= 1 s for 24 h text queries at 1M rows/day (s02 common, s03 rare) | RLS on: **fail** at 1M for common (p95 1226 ms), pass for rare (757); 5M run (same 24 h volume) pass (926, 773) | RLS on: common 1914 ms **fail**; rare cell invalid (37.9 s outlier, 618 ms at 5M) so **insufficient evidence**; 5M common 581 pass. Control: pass (19 / 6.5 ms) | RLS on: common pass (104 ms); rare **fail** (timeouts at 1M, p95 3209 ms at 5M). Control: pass (73 / 5 ms) |
| 5 s hard limit holds at 5M rows (all 10 shapes, 24 h and 7 d) | pass: max p99 3746 ms, no timeouts | pass (RLS on): max 2768 ms, no timeouts. Control: pass | **fail** (RLS on): s04b timed out 6/6, s08b 3/6, s10b p99 3993 ms. Control: pass (max 689 ms) |
| Storage <= 2 GB per 1M rows incl. index | pass 0.56 to 0.67 GB | pass 0.70 to 0.81 GB (index 137 MB/M) | pass 0.64 to 0.76 GB (index 87 MB/M) |
| Ingest drop <= 25 % at 200 events/s | pass (reference, 205.8/s) | pass (206.0/s, no lag) | pass (205.8/s, no lag); stored column T2b pass (205.9/s) |
| Ingest drop <= 25 % at saturation | reference | fastupdate on: pass at 4 conn (-9.6 %) and 1 conn (-8.6 %), bulk -29 % **fail**; fastupdate off: **fail** (-38 % / -25 %, bulk -75 %) | expression index: pass (no measurable drop); stored column T2b: pass 4 conn (-16 %), bulk -41 % **fail** |
| Partition detach time with the index (report) | 6 ms + drop 41 ms | 7 ms + 41 ms | 6 ms + 33 ms (150k-row partitions only) |
| EXPLAIN proves partition pruning | pass (2 of 7; runtime pruning removes 5) | same | same |
| Histogram fits 5 s budget | pass (p95 553 to 958 ms) | pass (530 to 958 ms) | with text term fails (RLS on); structured 786 to 1286 ms pass |
| Any candidate meets the thresholds (else ADR-001 extraction trigger) | see note | see note | see note |

Note: against the proposed thresholds, **in the RLS-on configuration** no candidate passes every row at 1M (T0 fails the common-term p95 at 1M rows by 226 ms, T1 gives no index benefit and fails common-term p95 at 1M, T2 fails rare-term queries); **in the RLS-off control** T1 and T2 pass every latency and storage row, with the ingest rows as above. Whether the RLS finding can be engineered around was not tested; that is a prerequisite for interpreting the control as achievable.

## Additional evidence the owner would need

1. A workaround test for headline 1 under the real roles (`nexus_app`, non-owner): a `LEAKPROOF` search function (needs a superuser migration, not allowed here), a different policy shape, or a `SECURITY DEFINER` path; plus its isolation proof.
2. Re-run on production-like hardware (known CPU, memory limit, SSD class, `shared_buffers` sized as planned) with interleaved candidates and a drift control, real log messages (length distribution, cardinality), and a real tenant mix.
3. Rare short-term (1 to 2 character) queries on the large dataset with the trigram index (RLS off), and predicate forms at 5M (not run, scope reduced).
4. Ingest at production batch composition with the full index set (pk, dedup, partial severity index, five btrees) and partitions of 1M rows and more; sustained multi-hour runs with autovacuum and GIN cleanup; replication and WAL volume.
5. Detach and drop of full-size partitions (700k to 1M rows) under concurrent readers.
6. The stored generated column cost isolated per row, and `tsvector` with other configurations (only `simple` measured).
7. Cause of the 37.9 s outlier (T1 s03, 1M).

## Reproduce

```bash
cd spikes/s4-log-search   # needs the local docker PostgreSQL and the repo .env (DATABASE_URL_OWNER)
node 01-setup.mjs stage1            # table, 1M rows, btrees
node 02-queries.mjs 1m T0,T1,T2     # S4_RLS=off node 02-queries.mjs 1m T1,T2  (control, S4_BUILD_REPS=1)
node 03-ingest.mjs 5 ; node 04-detach.mjs 150000
node 05-correctness.mjs small ; node 05-correctness.mjs forms 1m ; S4_RLS=off node 05-correctness.mjs forms 1m
node 06-rls-planner.mjs
node 01-setup.mjs stage2            # +4M rows (drops pk and dedup first); node 02-queries.mjs 5m ...
node 07-tables.mjs                  # markdown tables from results/*.json
node 08-cleanup.mjs                 # drops schema s4_logsearch (incl. pg_trgm) and verifies the catalog
```

Cleanup performed: the schema `s4_logsearch` (all tables, the `pg_trgm` extension created in it) was dropped; a catalog query found no `s4_` schemas, relations, roles or the extension afterwards. Raw results: `spikes/s4-log-search/results/*.json` and `explain-*.txt`.
