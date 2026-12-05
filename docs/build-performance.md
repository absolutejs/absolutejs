# Measuring and controlling builds

Set `ABSOLUTE_BUILD_TRACE=1` for `absolute build` or `absolute compile`.
Private append-only records go to `.absolutejs/diagnostics/build-*.jsonl`,
outside served build outputs. Preserve this directory after a crash. Files
are created owner-readable/writable; no environment values or process command
lines are recorded. Keep these diagnostics out of public artifacts.

The existing `.absolute-trace` summary remains available and now includes
compression. Phase start/end records survive a thrown build failure. An
unfinished phase or operation without a completion event means interrupted,
not successful. A hard kill cannot run a finalizer; the journal retains the
last written event, but cannot promise durability across power loss.

On Linux, `absolute compile` starts an independent 100 ms sampler. It records
root PID RSS, the kernel's process-lifetime high-water mark, and descendant
PIDs/RSS. Sampling continues when the compiler event loop is blocked. Tree RSS
is a sum and can double-count shared pages; it is not physical memory usage.
A sampled peak is a lower bound, not a guaranteed peak. Compiler worker threads
are already included in root RSS. Other platforms record phase-boundary memory
and CPU snapshots only. CPU counters are cumulative microseconds; memory fields
name their units. Match operation, phase and cache records by PID and timestamp;
each journal also has its own run ID.

Full compile stage markers distinguish assets, server bundling, prerendering,
entrypoint generation and binary compilation. Vue records disk hits, memo hits,
actual compiles and timings. Cache misses distinguish missing/invalid entries,
changed keys or type dependencies, disabled caching, uncacheable children,
and read failures. Cache-write failures include filesystem
error codes without exposing file contents. These counters preserve validation;
they do not authorize reusing stale entries. Separately, the build records worker utilization and resolved
parallelism. Timings for overlapping work must not be added as wall time.
Production does not use the development vendor cache. Signing a build does not
prohibit compiler caching; output verification remains a separate requirement.

## Parallelism

- `bundlerConcurrency` in `absolute.config.ts` controls the seven independent
  application bundler passes. `ABSOLUTE_BUILD_BUNDLERS` overrides it (integer
  1–7). Invalid values fail clearly. Default: at least one, at most three,
  bounded by available CPUs and one slot per 2 GiB available memory.
- `compressionConcurrency` controls files being read/compressed/written at once.
  `ABSOLUTE_BUILD_COMPRESSION_CONCURRENCY` overrides it (integer 1–16). Default:
  available CPUs, at most four, with one slot per 128 MiB currently available.
  Each file still gets Brotli and gzip; production builds exclude files that
  the existing static-serving rules already classify as private. Compression
  progress records the resolved limit, active/peak jobs, input bytes and counts.
- `ABSOLUTE_BUILD_WORKERS` retains its existing 0–64 override. Zero or one runs
  compiler jobs inline. Automatic selection uses available CPUs, at most eight
  workers, and 384 MiB per worker after reserving 2 GiB for the main process.
  Low-memory systems now fall back to inline work instead of forcing two workers.
- Available memory uses Linux `MemAvailable` (including reclaimable cache),
  portable free-memory fallback, and the process’s cgroup-v2 allowance plus
  its ancestor limits where available. These are scheduling estimates, not hard memory
  limits; cgroup v1 or inaccessible cgroup mounts may require explicit overrides.
- These settings do not schedule separate CLI invocations. Run separate dev
  and production release builds sequentially on a memory-constrained laptop.

Explicit settings allow repeatable comparisons; automatic settings adapt to
current machine load. The conservative default is not a claim that three passes
are universally faster or have lower peak memory. A single bundler or sourcemap
operation can still require substantial memory.

## Reproducible benchmark

Run `bun scripts/benchmarks/build-memory.ts` from this repository. It generates
48 synthetic Vue pages, compares 1/2/3/7 bundler slots with three cold/warm pairs
per setting. Set `ABSOLUTE_BENCH_WORKERS=auto` (or a number) to compare
worker settings. It saves raw results and per-file hashes in a printed temporary
directory. Trials run serially, with a 2 GiB sampled root-RSS stop and 120-second
stop. This is a guardrail, not a kernel-enforced memory limit. Cold means the
project compiler cache was removed; it does not flush the OS filesystem cache.
Warm means the same source/path is rebuilt in a new process.

Run without concurrent lint, typecheck or other builds. Compare medians and
ranges, inspect cache counters, and verify output equivalence. Manifest JSON
key order can vary with asynchronous completion; do not confuse that with a
JavaScript/CSS content difference. These fixtures cannot establish Dealroom's
production memory ceiling or prove the previous 8 GiB peak has been eliminated.

## Initial measurements (2026-12-05)

The retained JSON reports contain 48 successful builds (24 inline-worker,
24 automatic-worker). All non-manifest artifacts were identical within each
matrix. The first matrix's cold/warm manifests differed only in key order.
For this small fixture, inline compilation was faster and generally smaller:
with three bundler slots, cold median was 1.66 s / 815 MiB sampled root RSS;
automatic workers measured 2.89 s / 1,198 MiB. Worker startup is not free.
These exploratory results are not a production performance guarantee, and the
automatic-worker report notes brief competing test activity. Larger projects
must be measured separately before choosing an optimal worker default.

## Application asset-build reproduction (2026-12-05)

A 472-component application asset build was replayed without production
credentials, using its installed compiler dependencies, one compiler worker and
one bundler slot. Each run used a cgroup-v2 4 GiB memory limit with swap disabled.
The original compression stage was killed (exit 137). It queued 908 files,
including 95 private server artifacts totaling approximately 226 MiB.

Bounding the entire read/compress/write pipeline and excluding private artifacts
completed a cold build in 39.6 seconds (3,322 MiB sampled root RSS), and a warm
build in 34.4 seconds (3,530 MiB sampled root RSS). Compression processed 813
candidate files totaling approximately 101 MiB; all 1,396 generated gzip/Brotli
copies decoded exactly to their originals. The warm build reused 393 component
compilations and recompiled 79. Warm caching improved time in this observation,
not peak RSS. Shared-memory RSS accounting differs from cgroup memory charges.

These are asset builds, not complete application server/binary release builds.
They establish the compression failure and its repair under the same memory
limit, not a universal memory ceiling or speed guarantee. Concurrent machine
activity and sampling granularity limit comparisons.

A subsequent instrumented warm replay explained all 79 recompilations:
23 external-style dependencies and 56 components depending on uncacheable
children, with zero cache-write failures. These intentional bypasses preserve
correctness until external stylesheet dependency invalidation is supported.
The replay again completed under the same cap; its 59.3-second elapsed time
also illustrates why exploratory runs under competing host load are not
controlled speed comparisons.

## Complete release compiler measurements

The same application was subsequently run through the full standalone compiler,
including server bundling, prerendering, executable generation and its release
artifact checks. A 4 GiB cap was not reliable: a repeat hit a kernel-confirmed
cgroup OOM at executable generation. Final cold/warm runs under a 5 GiB cap both
passed (115.9 s / 103.6 s), with cgroup peaks of 4.65 / 4.55 GiB and sampled
compiler RSS peaks of 3,870 / 3,809 MiB. The warm run restored a validated cache
and reused 393 of 472 Vue compilations.

`absolute compile` now removes its prior server bundle and compressed copies
before the asset pass, avoiding compression/embedding of obsolete server files.
It also collects dead temporary allocations between major compiler stages;
`compile-memory-release-start/end` records report the memory snapshots and
collection duration. Those collections totaled 4.26 s cold and 3.16 s warm in
these runs. Development/HMR cache lifetime is unchanged. These measurements
include competing host activity and are not universal limits or speed guarantees.

## Resolved Vue stylesheet caching

Vue cache keys now include the exact preprocessed CSS and expanded relative
imports consumed by the SFC compiler. Styles are resolved before every lookup;
Sass/Less/Stylus resolution changes, nested edits and newly added imports therefore
invalidate the affected component and its ancestors. Workers compile that same
snapshot rather than reading imports again after the key was calculated.

The source-only in-memory shortcut was removed: same-process rebuilds now use
the same dependency validation as restarted builds. Per-pass deduplication remains.
Cache format 6 invalidates older entries. The journal's `styleValidationMs` reports
this remaining validation work separately; it is an aggregate of overlapping
operations, not additional wall-clock time. This caches SFC compilation, not
preprocessor execution or the complete release build.

The credential-free Dealroom asset replay under the same 4 GiB cap completed
cold/warm in 67.84 s / 49.45 s. Cold compiled 472 components; warm reused all
472 with zero compilations, cache misses or write failures. Aggregate style
validation was 270 ms cold / 220 ms warm. These runs had competing host load
and measure assets only, not the full executable release pipeline.

## Source maps, compression reuse and executable contents

Source-map chaining now decodes, traces and encodes outer segments incrementally,
rather than holding both decoded and rewritten object graphs. Source lookup uses
indexed maps instead of repeated linear searches. A synthetic one-million-segment
comparison against the retained implementation produced identical output hashes:
381 ms / 347 MiB post-operation RSS before, 331 ms / 107 MiB after. This fixture
isolates the algorithm; it is not a full-build memory guarantee.

Production asset compression uses a private, content-addressed cache under
`.absolutejs/compile-cache/compression`. Keys include input bytes, encoder settings
and runtime versions. Every restored pair must decode to the original bytes under
a bounded output size. Invalid or unavailable cache entries cause recompression;
write failures remain nonfatal and are counted. Shrinking assets remove stale
compressed sidecars. `ABSOLUTE_COMPILE_CACHE=0` disables reuse. Progress journals
report hits, misses and write failures.

The standalone compiler hashes embedded files with a bounded buffer and shares
identical payloads while retaining every runtime path. It does not discard package
files based on extension or inferred lack of use. The private
`compile-embedded-files` journal reports total/unique bytes, duplicate bytes, file
counts and the largest files. The application audit found 9,321 paths backed by
8,074 unique payloads, eliminating 66.3 MiB of duplicate embedding input.

Before private-payload compression, full production-configured cold/warm checks
under a 5 GiB limit completed in 92.2 s / 81.1 s. The warm run reused all 472 Vue compilations and all 699 compressed
assets; compression took 1.21 s versus 4.22 s cold. The executable was 774 MiB.
Cgroup peaks were 4.33 / 4.86 GiB: the time savings do not establish a consistently
lower peak. Retain the 5 GiB cap and distinguish cgroup charges from process RSS.
The independent Linux sampler now reports anonymous, file-cache, kernel and shared
memory, current/peak/limit bytes, and memory-pressure/OOM counters. Unsupported
cgroup access is explicit in the journal rather than silently omitted.

Validation includes build/core regression tests; corruption, configuration and
resolver-invalidation cases; copied executables covering Vue, Angular, Svelte,
runtime files, dependency assets and duplicate public URLs; and a real 913-file
artifact signature/extraction round trip using an ephemeral diagnostic key.
Diagnostic artifacts are not deployable release attestations.

Large private executable payloads (at least 1 MiB) now use streamed, fast gzip
before embedding when it saves at least 10%. Payloads with any public alias stay
raw. No source text, mapping or runtime dependency is dropped. Staging is outside
the served output tree and is removed after the binary build, including failures;
queued jobs drain before cleanup. At first runtime materialization, four workers
restore the exact original paths and bytes with bounded decompression sizes.
This trades one-time startup decompression for smaller executable inputs and
lower build-memory pressure. Copied-binary tests cover all supported web renderers.

Server-map rebasing also writes base64 in bounded chunks (multiples of three
bytes), preserving the exact JSON and trailing whitespace instead of allocating
a complete replacement base64 string and server-file buffer. Tests compare full
output bytes across Unicode and padding boundaries and preserve identical map
text that occurs earlier inside the JavaScript.


The final full warm production-configured diagnostic build completed in 75.2 s,
compared with the earlier 103.6 s baseline. It reused all 472 Vue compilations and
699 compression entries. The executable measured 615.6 MiB versus the original
803 MiB; eleven compressed private payloads saved approximately 159 MiB before
executable packaging. Peak cgroup memory was 3.89 GiB with zero OOM events.
These are observed runs on a shared host, not guaranteed timings. Keep the 5 GiB
release cap: earlier repeats demonstrate why a single sub-4-GiB result is not
sufficient headroom evidence. Final build/core regression coverage passed 1,488
tests; copied-executable integration coverage passed all six scenarios.
