# Behind a proxy

A server behind a load balancer, a CDN or nginx does not see the request the
browser made. It sees the proxy's: often plain HTTP, sometimes addressed to
an internal host name, always from the proxy's address. The proxy says what
the original was in forwarded headers, and the question is which of them to
believe.

```ts
// absolute.config.ts
export default defineConfig({ trustProxy: true });
```

## What needs the setting, and what does not

| What                | Header                                | Believed                     |
| ------------------- | ------------------------------------- | ---------------------------- |
| The original scheme | `x-forwarded-proto`, `Forwarded`      | Always                       |
| The original host   | `x-forwarded-host`, `Forwarded`       | Only with `trustProxy`       |
| The client address  | `x-forwarded-for`                     | Explicit rate-limit networks       |

**The scheme needs no setting.** It is used to mark cookies `Secure`, to
send HSTS and to write `https://` in absolute links. A client that lies
about it marks its own cookies `Secure`, which harms nobody. So the common
deployment — a platform that terminates TLS and passes `Host` through —
works with nothing configured.

**The host and the address do.** A forwarded host goes into absolute URLs in
the page, and a forwarded address is the key rate limiting counts by. On a
server clients reach directly those headers are the client's to choose: it
would pick where the page's links point, or get a fresh rate limit with
every request. Configure host forwarding and client address forwarding separately.

## What it changes

- **i18n's domain strategy** matches the host the browser asked for, not
  the upstream name the proxy forwarded to.
- **hreflang links** are built from that host.
- **The form-action CSRF check**, when the browser sends no
  `Sec-Fetch-Site`, compares `Origin` with that host. Without the setting,
  behind a proxy that rewrites `Host`, the comparison fails closed and the
  post is refused.
## Setting it

`trustProxy: true` in the config, or `ABSOLUTE_TRUST_PROXY=1` in the
environment, which wins. Leave it off for a server that terminates TLS
itself (see [PRODUCTION_TLS.md](./PRODUCTION_TLS.md)) or that anything can
reach without going through the proxy.

Configure your proxy to overwrite `x-forwarded-host`. An invalid forwarded
host is ignored even when trusted.

## Migrating framework rate limits from beta.578

Remove `rateLimit.trustProxy: true`. It now fails at startup. General
`trustProxy` and `ABSOLUTE_TRUST_PROXY` no longer change rate keys.
By default all requests from a proxy share its socket address. For one
trusted reverse proxy, substitute its actual source network below.

```ts
export default defineConfig({
    rateLimit: {
        limit: 100,
        windowMs: 60000,
        trustedProxies: 1,
        trustedProxyCidrs: ['192.0.2.10/32']
    }
});
```

Count hops from the socket toward the client. Each proxy must match a
configured network before the next address is read from the right of
`x-forwarded-for`. Restrict access to those proxies and ensure they
append the actual peer or overwrite untrusted input. With one proxy you
can set `clientIpHeader` to a single address header that it overwrites.
IPv6 clients share a /64 by default. Set `ipv6Prefix: 128` for individual
addresses. Missing sockets share one unknown bucket.

The shared fixed window starts at the first charged request. Use positive
integer limits, milliseconds and key caps. Counters remain process-local
and a full store evicts the least recently used key. Test distinct clients
and a repeated client through each real ingress before deployment.
