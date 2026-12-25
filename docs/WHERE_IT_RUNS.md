# Where AbsoluteJS runs

AbsoluteJS runs on **Bun**, and only on Bun. It does not run on Node.js, and
it does not run on edge runtimes. This page lists the places it does run and
says why the other two are out, as a decision rather than a gap.

## Supported targets

| Target | How | Details |
| --- | --- | --- |
| Any server or VM with Bun | `absolute start` (or `bun server.js` from the build) | `docs/PRODUCTION_TLS.md` for HTTPS and HTTP/2, `docs/CLUSTERING.md` for one process per core on Linux |
| Containers, including scale-to-zero platforms: Cloud Run, Fly Machines, Railway, Render, Knative, ECS/Fargate | The Dockerfile in `templates/container/` | `templates/container/README.md` |
| AWS Lambda | The same Dockerfile with `--target lambda`, through the AWS Lambda Web Adapter | `templates/container/README.md` (AWS Lambda); verified under AWS's Lambda Runtime Interface Emulator |
| A single executable, no Bun installed on the host | `absolute compile`, with `--target` for Linux (x64, arm64, glibc or musl), macOS or Windows | `docs/COMPILE_TARGETS.md` |
| A static host (GitHub Pages, Netlify, S3, any file server) | `absolute export`, for pages that need no server | `docs/STATIC_EXPORT.md` |

## Not supported, by decision

**Node.js.** The framework is built on Bun's own APIs: the server
(`Bun.serve`), the bundler (`Bun.build`), file and process APIs, and more,
called directly from about 140 source files. A Node target would be a port
of the framework and a second runtime to test on every change. Every
platform in the table above runs Bun, or runs a container or an executable,
which covers the hosts that matter without it.

**Edge runtimes** (Cloudflare Workers, Vercel Edge, Deno Deploy). Bun does
not run on them, and the Bun server is fast enough that the latency an edge
location saves is marginal. `docs/SERVERLESS_TARGETS_PLAN.md` goes through
each platform. A CDN in front of an AbsoluteJS server still works, and
partial prerendering has an edge mode for exactly that (`static.partial: { edge: true }`).

**A deployment-adapter API.** There is no plugin interface for hosting
targets. With the targets above sharing little beyond "run the server", an
interface would be an abstraction ahead of need; it can be added if a target
appears that needs one.
