# External services (remote mode)

In `AUTHZ_MODE=remote`, this fork depends on two external capabilities, both reached over the published
contract in [`../integrations/authorization/`](../integrations/authorization/). You can implement them
yourself; the CCC platform is one implementation, and a zero-dependency reference stub ships at
[`../../examples/integrations/authorization-stub/`](../../examples/integrations/authorization-stub/).

If you only want to run Docmost by itself, use `AUTHZ_MODE=native` and ignore this document
(see [`standalone.md`](./standalone.md)).

## 1. Authorization service (required in remote mode)

The fork delegates every fine-grained authorization decision to this service and fails closed if it is
unreachable. Contract: `authorization-service.openapi.json` (six `POST` endpoints: `check`, `check-bulk`,
`filter-resources`, `lookup-resources`, `filter-subjects`, and `audit/ingest`).

Configuration:

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `AUTHZ_MODE` | yes | none | must be `remote` to use these services |
| `PLATFORM_AUTHZ_URL` | yes (remote) | none | base URL of your authorization service (no path prefix) |
| `PLATFORM_AUTHZ_SERVICE_SECRET` | yes (remote) | none | shared secret (>= 16 chars) sent as `x-authz-service-secret` |
| `PLATFORM_AUTHZ_TIMEOUT_MS` | no | 1500 | per-request timeout, clamped to [250, 60000] |

Behavior you must design around:

- **Fail-closed.** A non-2xx, a timeout, a dropped connection, or a malformed body never grants anything.
  Returning `5xx` on your own errors is safe: it degrades to a refusal, never to allow. The fork answers its
  own caller a retryable **503** (with `Retry-After`) when you could not answer: for a point decision (#696), and
  for a list — `filter-resources`, `lookup-resources`, `filter-subjects` and the sidebar's `check-bulk` (#716).
  A list is never answered empty or partial (one failed chunk fails the whole call), because an empty list reads
  as "you have nothing" and a partial one would make a move-to-space or duplicate act on part of a page tree.
  This includes the page `locked` check, where `false` means *unrestricted*: a failed or malformed `check-bulk`
  carrying `locked` is a 503, never "unrestricted", and never falls back to the space role. A PDP that does not
  model restriction must answer `locked: true`: `locked` works the opposite way to `view` and `edit`, whose safe
  answer is `false`. The one degrade is the realtime socket connect, which joins no space rooms rather than
  dropping the socket. A well-formed empty
  answer from you (`{ "ids": [] }`) is a real "none" and is passed on as such.
- **"No view, not locked" is checked against the fork's own rows.** When you answer `view=false` AND
  `locked=false` for a page (as a PDP does for a page it has no placement for: trashed, or not yet synced), the
  fork walks that page's restriction lineage in its own database: the page itself and every ancestor, trashed
  ones included. The space role decides only if that walk reaches a root and finds no restriction. Anything
  else is **restricted with no access**. Live collab connections are re-checked by the same rule (#501); there a
  failed lineage read counts as unknown, like a failed `check-bulk`.
- **Constant-time secret check.** Compare `x-authz-service-secret` in constant time; `401` on mismatch, `503`
  if you have no secret configured.
- **Respond within the timeout.** The fork aborts the request at `PLATFORM_AUTHZ_TIMEOUT_MS`.
- **Subject shape.** Subjects always arrive as `{ "provider": "docmost", "externalId": <docmost user id> }`.

## 2. Audit sink (fire-and-forget)

The fork forwards domain-audit events to `POST /audit/ingest` (part of the same contract and the same
`PLATFORM_AUTHZ_URL` base and secret). This is fire-and-forget: the fork does not read the response body and
swallows errors, so audit never blocks a user request. A faithful sink returns `202 { accepted, persisted }`.

## 3. The service bridge (the platform calls the fork)

In remote mode the fork also EXPOSES east-west endpoints an integrating platform uses to provision a shadow
user and mint a Docmost session, and to re-check or cut live realtime connections after a revocation. Contract:
`service-bridge.openapi.json`. These are gated by the same `x-authz-service-secret` header (plus per-route
scopes on `/api/service/*`) and are keyed only on an opaque `externalId`, so a caller can never select an
arbitrary Docmost identity. You implement a *caller* for these; the fork is the server.

## Reference implementation and quickstart

See [`../integrations/authorization/README.md`](../integrations/authorization/README.md) for the full
contract walkthrough and [`../../examples/integrations/authorization-stub/`](../../examples/integrations/authorization-stub/)
for a runnable, deny-by-default reference authorization service you can point the fork at in remote mode.
