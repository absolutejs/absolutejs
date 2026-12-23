# Mobile Sync 4.7 migration

For managed 4.7.1 projects, update Sync to 4.7.2, regenerate the shells and rebuild. Keep the existing verified namespace and protected queue. Sync now handles connection backoff when the policy endpoint is unreachable or returns 502, 503 or 504. Check that a denial clears views immediately and that an outage never extends the saved deadline.

For legacy namespace-only projects, stop foreground and background writers before installing the new shell. Inventory every old namespace. Use Sync's quarantineSyncNamespace with a stopped-worker attestation, operator, reason and independent evidence. It deletes old snapshots and holds queued mutations. Use reviewSyncOperation to confirm completion or verified no effect. Reissue only verified no-effect operations after new approval under fresh IDs. Never relabel the old namespace.

## Server

Install @absolutejs/sync 4.7.2. Mount the policy at the production HTTPS origin behind authentication, origin and CSRF checks, and a request body limit. Disable redirects. Example with Elysia and application-owned callbacks

```ts
import { createMobileSyncPolicy } from '@absolutejs/absolute/mobile/sync'

const mobile = createMobileSyncPolicy({
  authenticate: request => sessions.currentVerifiedGrant(request),
  authorize: (grant, action, operation) =>
    permissions.allowSync(grant.identity, action, operation)
})
app.post('/__absolute/sync/session', ({ request }) => mobile.session(request),
  { parse: 'none' })
```

Resolve tenant, actor, account, permissionRevision and sessionId from the current authenticated session. Return these five strings under identity, plus an opaque namespace unique to that exact identity, readUntil in Unix milliseconds up to 24 hours ahead and retry set to review. Use durable-receipts only if the receiver atomically binds each operation ID, exact request and protected result to the verified scope. Issue a fresh namespace and session ID after sign-out, account change or revision change. Never put credentials in a grant.

Check open, connect, enqueue, dispatch and commit against current grants. Validate operation names and arguments for writes. The session endpoint alone cannot authorize the data plane. In the authenticated Sync engine, bind sessionKey and durableMutations.scope to the same syncSessionKey(identity). At socket and background HTTP dispatch call mobile.scope(request, originalIdentity, operation) to verify the original scope against current credentials. Enforce current resource permission for pulls and mutations, invalidate revoked sockets and implement durableMutations.run transactionally. Serve headless Sync at /__absolute/sync/background. A transport outage permits only protected local reads until the saved deadline. A denied session requires fresh approval. Restart with a fresh lease after expiry.

## Native cutover

Run absolute mobile sync for each target, inspect sync.session in mobile release diagnostics and rebuild the native binaries. Capacitor uses sync-capacitor 0.10.0. For suspended delivery mount createNativeSyncBroker from @absolutejs/sync-capacitor/server at /sync/native/lease and /sync/native/send. Authenticate a separate revocable device credential, atomically issue and consume single-use grants, and recheck the exact batch. Enroll ManagedSyncWorker from trusted Android or iOS code with the origin, namespace, syncSessionKey(identity), deadline, retry policy and dedicated credential. Clear the worker and revoke the device grant on logout. JavaScript cannot provision the native credential. Without enrollment native background delivery remains off.

Expo uses sync-expo 0.1.0. Edit the generated project's host-owned src/syncPolicy.ts to register named routes with explicit projections and authorization. Use the native managed Sync client for mutations. Restrict offline reads to already authorized cached views. The default map is empty. In the bundled page use getMobilePageSync() from @absolutejs/absolute/mobile for read, mutate and subscribe. Remote development pages have no managed bridge. A native rebuild is required for the iOS frame guard and Android WebMessage listener. Test logout, a denied revision, a second account, offline expiry and a lost receipt before rollout.
