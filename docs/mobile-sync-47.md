# Mobile Sync 4.9 migration

From 4.8, retain the existing verified session and transaction fence. Regenerate both shells and rebuild. For collaboration, stop old writers, inventory retired IDs and follow the [document cutover guide](https://github.com/absolutejs/sync/blob/a4e1e258fcea51d61e03b84f7945dc8ec6eab27e/docs/documents-49.md). Use registerDocument and a new protected openDocumentSession child per editor. Verify that withdrawing one document leaves other documents usable and that drafts require fresh access for review.

For managed 4.7 projects, complete server cutover first, update Sync to 4.9.0, regenerate the shells and rebuild. Keep the existing verified namespace and protected queue. Sync now handles connection backoff when the policy endpoint is unreachable or returns 502, 503 or 504. Check that a denial clears views immediately and that an outage never extends the saved deadline.

For legacy namespace-only projects, stop foreground and background writers before installing the new shell. Inventory every old namespace. Use Sync's quarantineSyncNamespace with a stopped-worker attestation, operator, reason and independent evidence. It deletes old snapshots and holds queued mutations. Use reviewSyncOperation to confirm completion or verified no effect. Reissue only verified no-effect operations after new approval under fresh IDs. Never relabel the old namespace.

## Server

Stop all writers and follow [Sync’s offline receipt review](https://github.com/absolutejs/sync/blob/b9d67f3db6311a6ed75ce965048585e87e47ea7d/docs/managed-48.md). Every old receipt needs independent review. Keep unverifiable operations permanently fenced. Do not start clients until the review and grant inventory are complete.

Install @absolutejs/sync 4.9.0. Mount the policy at the production HTTPS origin behind authentication, origin and CSRF checks, and a request body limit. Disable redirects. Example with Elysia and application-owned callbacks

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

Use the same policy for the data plane. The following example assumes a host-owned PostgreSQL transaction adapter named db.

```ts
import { createSyncEngine, headlessSyncRoute } from '@absolutejs/sync/engine'
import { createPostgresMutationRunner, createPostgresSessionFence } from '@absolutejs/sync/postgres'

const engine = createSyncEngine(mobile.engineOptions({
  run: createPostgresMutationRunner(db),
  fence: createPostgresSessionFence(db)
}))
const background = headlessSyncRoute(engine, {
  resolveContext: c => mobile.context(c.request as Request)
})
app.post('/__absolute/sync/background', background)
```

Resolve mobile.context(request) once for each authenticated socket or HTTP request. Pass that exact object to Sync. The helper reauthenticates the original request against current host state, checks the original identity and namespace and calls authorize with dispatch and the actual operation. The host must authorize the named resource and arguments, including reads and tenant-qualified presence rooms. Deny unknown operations. Return a stable grant on repeated authentication. Never mint a new session on a permission check.

Provision an expiring grant row for each syncSessionKey(identity). Update its revoked_at in the same transaction as permission loss. Use only transactional writers and an outbox for external effects. Call engine.invalidateSession(previousKey) on every replica after revocation. Invalidate affected collection permissions when access changes. Test a revoked idle connection, a lost reply and a revocation racing a write. Session endpoint availability alone cannot prove the database contract.

## Native cutover

Run absolute mobile sync for each target, inspect sync.session in mobile release diagnostics and rebuild the native binaries. Capacitor uses sync-capacitor 0.10.0. For suspended delivery mount createNativeSyncBroker from @absolutejs/sync-capacitor/server at /sync/native/lease and /sync/native/send. Authenticate a separate revocable device credential, atomically issue and consume single-use grants, and recheck the exact batch. Enroll ManagedSyncWorker from trusted Android or iOS code with the origin, namespace, syncSessionKey(identity), deadline, retry policy and dedicated credential. Clear the worker and revoke the device grant on logout. JavaScript cannot provision the native credential. Without enrollment native background delivery remains off.

Expo uses sync-expo 0.1.0. Edit the generated project's host-owned src/syncPolicy.ts to register named routes with explicit projections and authorization. Use the native managed Sync client for mutations. Restrict offline reads to already authorized cached views. The default map is empty. In the bundled page use getMobilePageSync() from @absolutejs/absolute/mobile for read, mutate and subscribe. Remote development pages have no managed bridge. A native rebuild is required for the iOS frame guard and Android WebMessage listener. Test logout, a denied revision, a second account, offline expiry and a lost receipt before rollout.
