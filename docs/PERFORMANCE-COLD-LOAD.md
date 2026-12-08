# Profiling the 1,000-invoice initial read

December 4, 2026. The [matched Angular benchmark](PERFORMANCE-APOLLO.md) identified an approximately 49 ms initial-load gap between Tandrove and Apollo. This investigation uses the same two independent Angular consumers, empty client caches, one loopback GraphQL read and verification of every rendered row. Each initial read returned 198,470 bytes.

## Where the time goes

Each cell is the **mean paired difference** in milliseconds (Tandrove minus Apollo). Within each run the four intervals partition the time from opening the watches to observing both updated lists in the DOM. Chromium Resource Timing supplies request start and response end. The shared Angular row mapper marks the first populated row. [First 32 pairs](measurements/b7-cold-phases-1.json) · [Second 32 pairs](measurements/b7-cold-phases-2.json)

| Interval                                                 |      Run 1 |      Run 2 |
| -------------------------------------------------------- | ---------: | ---------: |
| Open watches to start of fetch                           |      +1.18 |      +1.07 |
| Fetch start to end of response body                      |      +0.16 |      −0.21 |
| End of body to first populated row in the Angular mapper |     +50.76 |     +48.93 |
| First populated row to both DOMs updated                 |      +0.94 |      +0.81 |
| **Total**                                                | **+53.04** | **+50.60** |

The response-end to first-row interval accounts for 96–97% of the mean difference. It includes response parsing, scheduling, and client work before Angular consumes the records. The total median latencies were 125.65 / 121.20 ms for Tandrove and 75.95 / 71.85 ms for Apollo.

## Which code is expensive

A separate Chromium CPU sampling run captured only the initial watch through both DOM updates, with four warmup pairs and twelve measured pairs. Tandrove’s `AcquisitionVersions.filter` appeared on the stack in **516 of 1,457 samples (35.4%)**, including 337 directly in the function. Store commit appeared in 327 samples, including 165 in projection-signature construction. Reconciliation appeared in 186. On Apollo, normalized cache diff and write appeared in 348 and 303 of 860 samples respectively. Stack counts overlap and include scheduler and sampling effects. The paired wall-clock experiment below measures the effect of changing one search. [CPU run](measurements/b7-cold-cpu-run.json) · [Source-mapped stacks and capture hashes](measurements/b7-cold-cpu-stacks.json)

Before committing a nested object such as `invoice.user`, Tandrove checks that at least one eligible descendant such as `user.name` belongs to that same invoice. This preserves existing branch errors when a newer request has superseded all of an older response’s descendant writes. The existing implementation starts searching at the beginning of the change list for each object. Later invoices revisit earlier invoices’ changes. The selective `accountId` operation has no nested object marker in this fixture.

## Isolating the descendant search

We replayed the search on the uncontended batch emitted by the billing decoder and reconciler. For 100 invoices the current search examines **25,350** candidates. For 1,000 invoices it examines **2,503,500**. Grouping paths by canonical invoice identity first reduces the corresponding descendant searches to **500** and **5,000** visits, plus a pass to build the index. At 1,000 invoices the batch contains 5,001 changes including the membership entry. These counts describe the search on this fixture. [Count diagnostic](../apps/billing-demo/bench/matched-descendant-count.mjs)

We then ran the original uninstrumented benchmark in a separate checkout, first on the baseline, twice with a temporary index, and once more after restoring the baseline. Each run used a fresh browser process. The index changes the search within a batch and retains the same record identity, argument and strict-descendant tests. Both baseline browser bundles matched the historical benchmark byte for byte. Both experimental bundles matched each other. All four runs passed the request and rendered-data assertions. [Experimental patch](measurements/b7-cold-descendant-index.patch) · [Paired samples, environment and build fingerprints](measurements/b7-cold-descendant-abba.json)

| 1,000 rows        | Apollo initial median | Tandrove initial median | Mean paired initial gap | Tandrove refresh median |
| ----------------- | --------------------: | ----------------------: | ----------------------: | ----------------------: |
| Baseline 1        |              98.00 ms |               167.50 ms |               +69.60 ms |                82.65 ms |
| Indexed 1         |              95.85 ms |               102.50 ms |                +6.02 ms |                81.80 ms |
| Indexed 2         |              97.35 ms |               107.90 ms |                +9.87 ms |                82.95 ms |
| Restored baseline |              99.30 ms |               176.75 ms |               +77.39 ms |                87.30 ms |

The mean paired gap in this experiment fell from **73.50 ms to 7.95 ms**, an 89% reduction. Restoring the original search brought the gap back. Absolute times varied between sessions, including the original 49 ms finding. The experiment identifies the cross-record scan as the dominant cause on this workload. Tandrove’s indexed initial read still took longer than Apollo’s on average.

The archived patch isolates the effect of indexing. The production change and its checks follow below.

## Production fix

Tandrove now groups eligible field paths by canonical record identity for the duration of a single response. After version filtering, an object marker can consult those paths to determine whether a strict descendant survived. The existing argument-aware prefix comparison and output order are preserved. A response containing only leaf changes skips index construction.

The public-client race test starts two reads of the same nested object and finishes the narrower read first. When the older response arrives, one tenant keeps its newer branch error. Another tenant with the same invoice ID keeps its newer name and receives the eligible nickname. A focused filter test also checks equivalent record keys and argument objects built in different orders, strict ancestry, error and stale changes, nested markers, and output order.

The December 6 benchmark used the standard, uninstrumented `pnpm measure:apollo` command in baseline, production fix, production fix, baseline order. Each run measured 32 pairs per size after warmup. At 1,000 invoices the average paired initial-load gap fell from **48.70 ms to 4.00 ms**, a 92% reduction on this desktop. Tandrove retained a mean paired advantage of 34.54–35.44 ms on the selective refresh. Every measured pair passed the same two-request, response-size and rendered-row checks. [Paired observations, environment and source/build hashes](measurements/b7-production-descendant-abba.json)

| 1,000 rows       | Apollo initial median | Tandrove initial median | Mean paired initial gap | Apollo refresh median | Tandrove refresh median |
| ---------------- | --------------------: | ----------------------: | ----------------------: | --------------------: | ----------------------: |
| Baseline 1       |              72.40 ms |               123.00 ms |               +49.66 ms |              96.65 ms |                61.10 ms |
| Production fix 1 |              71.80 ms |                75.40 ms |                +3.19 ms |              96.05 ms |                59.90 ms |
| Production fix 2 |              71.10 ms |                78.55 ms |                +4.80 ms |              93.95 ms |                60.15 ms |
| Baseline 2       |              72.15 ms |               120.20 ms |               +47.74 ms |              95.75 ms |                59.30 ms |

At 100 invoices the mean paired initial-load gaps with the fix were +0.10 and +0.45 ms. The account ID refresh completed 4.23 and 3.55 ms sooner than Apollo in those runs. To reproduce the production comparison, run the standard command at the parent revision recorded in the archive, twice with the production fix and once more at the parent, saving the report after each run.

## Reproduce

Use the repository’s pinned dependencies and installed Playwright Chromium. Build the workspace libraries before running the diagnostics. Each timing command writes to its own directory under `.artifacts`. Copy a report before repeating that command.

```sh
pnpm --filter @tandrove/angular... --filter @tandrove/graphql... build
pnpm exec tsx apps/billing-demo/bench/matched.mjs --cold-phases
pnpm exec tsx apps/billing-demo/bench/matched.mjs --cpu-profile
pnpm exec tsx apps/billing-demo/bench/matched-descendant-count.mjs
```

The CPU mode retains individual Chromium profiles and the matching source map under `.artifacts/matched-cpu-profile/cpu-raw`. The wall-clock runs use the production-mode minified bundle. CPU sampling runs separately with identifier minification disabled for attribution. All results concern the desktop fixture and Angular DOM updates.

For the isolated comparison, use a separate checkout of `8381ea4f0ec21d82b27a0348fd8baec6aa6942bc` with the pinned dependencies. Keep a copy of the experimental patch outside that checkout. Run `pnpm measure:apollo`, apply the patch with `git apply`, run the same command twice, reverse the patch with `git apply -R`, then run the command once more. Save `.artifacts/matched/latest.json` after each run.
