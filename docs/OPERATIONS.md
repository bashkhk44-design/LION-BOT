# LION-BOT operational constraints

## Runtime model

- Run exactly one bot process against a given `lion_database.json` file.
- The JSON persistence layer uses a shared temporary path (`lion_database.json.tmp`) followed by rename.
- It does not implement a cross-process lock, lease, or concurrency-safe transaction protocol.
- Running multiple instances against the same database can cause lost updates or temporary-file collisions. Multi-process operation is unsupported.

## Inbox retention and recovery

- Inbox entries in `received`, `processing`, or `failed` state must not be deleted automatically. They may contain the only durable update payload needed for recovery or manual investigation.
- Only `received` updates are automatically replayed at startup.
- `processing` and `failed` updates remain parked for manual review and are not automatically replayed.
- When an update reaches `completed`, its raw Telegram update payload is removed; the completion metadata remains.
- Completed metadata is currently retained without automatic pruning. Do not add time-based or count-based deletion until production-like synthetic volume measurements, a recovery/audit retention requirement, and tests prove that pruning cannot remove incomplete work.
- The `/inbox` command is read-only and reports counts plus a bounded sample of parked update IDs; it does not expose stored payloads.

## Delivery guarantees

- Transaction outbox delivery is at-least-once, not exactly-once. A crash after Telegram accepts a message but before the `sent` state is persisted can result in a duplicate notification.
- Inbox idempotency prevents replay of updates already marked `completed`, and parks interrupted `processing` or `failed` updates. It does not guarantee that every business side effect is exactly-once across every possible crash boundary.
- Keep the existing synthetic integration tests as the required regression gate for persistence, inbox recovery, outbox delivery, and transaction state transitions.

## Safety boundary

- Tests must use synthetic player data and fake Telegram interfaces.
- Validation and CI must not start the live Telegram runtime, process real payments, or change real balances.
- Deployment and any live financial operation require a separate explicit operational approval.
