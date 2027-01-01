# Mixed islands on Linux x64

Local WSL2 run on 2026-12-29 with Bun 1.5.0+absolute.1 (9749a871a). See [fixture and reproduction steps](../../docs/EXPERIMENTAL_AOT.md#same-page-islands-and-linux-measurements) and [samples and binary identities](linux-x64.json). The fixture was built from the working source with the two fixes in this change. The timing run preceded package signing. It used the local built CLI for verified launch. No production traffic or deployment was involved.

| Launch | TCP ms | First complete page ms | Idle RSS MiB | Peak RSS MiB | Warm page ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| JIT standalone | 121.4 | 2559.0 | 351.2 | 379.4 | 5.53 |
| AOT standalone | 44.5 | 148.5 | 116.0 | 122.5 | 1.84 |
| Shared AOT directly | 46.8 | 151.8 | 111.0 | 117.7 | 2.15 |
| Shared AOT through run-aot | 440.5 | 557.7 | 110.9 | 117.6 | 2.21 |

Each row shows medians over eight starts, with warm latency pooled across 240 serial requests. The client and server shared CPUs 0 and 2. Each run used a new extraction directory with the OS cache left intact. TCP polling was at 1 ms intervals. The first page includes server startup and completion of the first dynamic request. Peak RSS comes from the server process after launch and may miss transient launcher and subprocess memory.

This fixture loads four frameworks. The JIT server accepted connections well before it returned a complete page. The results warrant profiling JIT module loading and the cost of verified launch separately. Preserve verification for deployments. Repeat on representative hosts and workloads before changing defaults. Standalone size dropped only about 2.2% from 258.0 to 252.2 MiB. The shared program still needs a matching runtime.
