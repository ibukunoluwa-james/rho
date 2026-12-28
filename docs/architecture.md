# How the code is organised

```text
packages/core        Rules and contracts. No network, no database.
packages/db          Postgres schema, migrations, encryption.
packages/payments    Stripe, Paystack, Telegram Stars.       Implements core's PaymentProvider.
packages/platforms   Discord, Telegram, WhatsApp.            Implements core's CommunityPlatform.
packages/engine      Joins the above: records payments, decides access, runs every job.
packages/simulators  Local stand-ins for the four outside services. Tests and demo only.
apps/web             Join pages, creator dashboard, webhook addresses.
apps/worker          Always running. Discord connection, queue, scheduled checks.
```

## The one rule that matters

Payment code never adds or removes anybody. It returns `DomainEvent`s. The engine writes them to the
`payments` ledger, `decideAccess()` works out who should be inside, and the worker makes the
platform match.

## Conventions

- TypeScript, ES modules, imports with the `.ts` ending, `import type` for types.
- Adapters take all settings through their constructor. They never read `process.env` or the database.
- Every adapter accepts a base URL so the simulators can stand in for the real service, and a
  `now: () => Date` where time matters. Business logic never calls `Date.now()` or SQL `now()`.
- Every outside call has a timeout (10 seconds unless there is a reason).
- Failures are `TemporaryError` (try again) or `PermanentError` (somebody has to change something).
  `PermanentError.userMessage` is shown to people, so write it for them.
- Every call that changes something must be safe to repeat.
- Tokens, keys and personal details never go into logs or error messages.
- Text shown to people is plain, short and free of jargon.
- Tests: `npm test` runs all of them, `npm test -- --project unit packages/payments` runs one folder.
