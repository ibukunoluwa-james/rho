# Architecture

How Rho is put together, and why it was built this way. For accounts and settings see [setup.md](setup.md). For running it see [operations.md](operations.md).

- [The system at a glance](#the-system-at-a-glance)
- [Folder structure](#folder-structure)
- [How the packages depend on each other](#how-the-packages-depend-on-each-other)
- [From payment to access](#from-payment-to-access)
- [From expiry to removal](#from-expiry-to-removal)
- [What happens when something is missed](#what-happens-when-something-is-missed)
- [The main tables](#the-main-tables)
- [Decisions, and what we chose them over](#decisions-and-what-we-chose-them-over)
- [Conventions](#conventions)

## The system at a glance

Rho is two programs and one Postgres database. The web app answers requests. The worker does everything that happens later or on a schedule. They never call each other: they share the database, and the job queue lives inside it.

```mermaid
flowchart TB
    people["Members and creators<br/>(browser)"]

    subgraph pay["Payment providers"]
        stripe["Stripe"]
        paystack["Paystack"]
    end

    subgraph chat["Community platforms"]
        telegram["Telegram<br/>(messages and Stars payments)"]
        discord["Discord"]
        whatsapp["WhatsApp"]
    end

    subgraph rho["Rho"]
        web["apps/web<br/>join pages, dashboard, webhooks"]
        db[("Postgres<br/>data and job queue")]
        worker["apps/worker<br/>jobs and scheduled checks"]
    end

    email["Email (SMTP)"]

    people -->|"join, pay, manage"| web
    pay -->|"webhooks"| web
    telegram -->|"webhooks"| web
    whatsapp -->|"webhooks"| web
    web <-->|"save events, add jobs"| db
    db <-->|"take jobs, save results"| worker
    discord -->|"live connection:<br/>who joined or left"| worker
    worker -->|"add, remove, message"| chat
    worker -->|"check, renew, stop charging"| pay
    worker -->|"reminders, alerts"| email
```

To keep the picture readable, it leaves out the calls the web app makes while somebody is waiting: starting a checkout, Discord sign-in, sign-in emails and Telegram bot replies.

## Folder structure

```text
rho/
├── apps/
│   ├── web/                  Next.js app
│   │   ├── app/
│   │   │   ├── join/         Join page and "am I in yet?" page
│   │   │   ├── dashboard/    Creator dashboard
│   │   │   ├── me/           A member's own page
│   │   │   ├── claim/        Existing members confirm an imported place
│   │   │   ├── login/        Creator sign-in
│   │   │   └── api/          Webhooks, sign-in callbacks, health check
│   │   ├── components/       Shared interface parts
│   │   └── lib/              Sessions, webhook intake, request limits
│   └── worker/src/
│       ├── main.ts           Starts and stops the process
│       ├── worker.ts         Runs jobs and the timetable
│       ├── discord-gateway.ts  Live connection to Discord
│       └── migrate.ts        Updates the database before a new version starts
├── packages/
│   ├── core/                 Rules and contracts. No network, no database
│   ├── db/                   Tables, migrations, encryption
│   ├── payments/             Stripe, Paystack, Telegram Stars
│   ├── platforms/            Discord, Telegram, WhatsApp
│   ├── engine/               Joins the above: payments in, access out
│   └── simulators/           Local stand-ins for the outside services
├── test/
│   ├── e2e/                  Whole system against the simulators
│   └── ui/                   Clicks through the demo in a real browser
├── scripts/                  Demo, development, test and load-test commands
├── docs/                     This file, setup and operations
├── compose.yaml              The whole product on one server
├── Dockerfile                One file, two images: web and worker
└── plan.md                   Product plan and launch conditions
```

Good places to start reading:

| File                                                           | What it answers                               |
| -------------------------------------------------------------- | --------------------------------------------- |
| [core/src/access.ts](../packages/core/src/access.ts)           | Should this person be inside, and until when? |
| [core/src/ports.ts](../packages/core/src/ports.ts)             | What must a payment provider or platform do?  |
| [engine/src/ledger.ts](../packages/engine/src/ledger.ts)       | How does a payment event become a record?     |
| [engine/src/access.ts](../packages/engine/src/access.ts)       | How is somebody added or removed?             |
| [engine/src/timetable.ts](../packages/engine/src/timetable.ts) | What runs, and how often?                     |
| [engine/src/runtime.ts](../packages/engine/src/runtime.ts)     | How is everything connected at startup?       |

## How the packages depend on each other

An arrow means "imports".

```mermaid
flowchart TB
    web["apps/web"] --> engine
    worker["apps/worker"] --> engine
    engine["engine"] --> payments["payments"]
    engine --> platforms["platforms"]
    engine --> db["db"]
    payments --> core["core"]
    platforms --> core
    db --> core
```

- The apps and the engine also import `core` directly. The apps use a few things from `db`, and the web app uses a few from `platforms`.
- `core` imports no other Rho package. It defines two contracts, `PaymentProvider` and `CommunityPlatform`. The `payments` and `platforms` packages implement them.
- `payments` and `platforms` do not know about each other or about the database.
- Nothing in the product imports `simulators`. Only the demo and the tests start them.

## From payment to access

**The one rule that matters: payment code never adds or removes anybody.** It returns `DomainEvent`s. The engine writes them to the `payments` table, `decideAccess()` works out who should be inside, and the worker makes the platform match.

```mermaid
sequenceDiagram
    actor Member
    participant Provider as Stripe or Paystack
    participant Web as Web app
    participant DB as Postgres
    participant Worker
    participant Discord

    Member->>Web: Sign in with Discord, choose a plan
    Web->>Provider: Create checkout
    Member->>Provider: Pay
    Provider->>Web: Webhook
    Web->>Web: Check signature
    Web->>DB: Save event, add job
    Web-->>Provider: 200 OK
    Worker->>DB: Take the event job
    Worker->>Provider: Read the payment again
    Worker->>DB: Write to payments, run decideAccess()
    Worker->>Discord: Add member and paid role
    Worker->>DB: Save actual = in
```

Each membership stores two separate facts:

- `desired`: whether the person should be inside. It is calculated from the `payments` table and a few flags, such as a ban or a free pass. It is never set by hand.
- `actual`: what the platform last told us.

When the two differ, the worker has something to do.

The other platforms differ in these ways:

- **Telegram:** the web app handles bot messages at once, because Telegram allows only 10 seconds to approve a checkout. A paid member taps a join link, and the bot approves the request after checking the same access record.
- **WhatsApp:** the worker cannot act, so it creates a task for the creator, who adds or removes the person and ticks it off.

## From expiry to removal

```mermaid
flowchart TD
    due["Access has ended:<br/>time ran out, or it<br/>was stopped early"] --> certain{"Refunded, disputed,<br/>banned or removed<br/>by the creator?"}
    certain -->|"Yes"| last
    certain -->|"No"| ask{"Ask the provider:<br/>was there a payment<br/>we missed?"}
    ask -->|"Yes"| stay["Record it.<br/>The member stays"]
    ask -->|"No"| last{"Read the database<br/>once more: still out?"}
    ask -->|"No clear answer"| hold["Keep the member and try again.<br/>After 6 hours, ask the creator"]
    last -->|"Yes"| remove["Remove, then check<br/>they are really gone"]
    last -->|"No"| stay2["The member stays"]
```

Removing somebody who has paid is worse than removing somebody a little late, so every doubtful case keeps the member inside. Failed removals are tried again up to 8 times with growing gaps, then shown to the creator.

## What happens when something is missed

Webhooks get lost, servers restart and people get in by other routes. Each case has a scheduled check behind it:

| What went wrong                               | What finds it                                                     | How often     |
| --------------------------------------------- | ----------------------------------------------------------------- | ------------- |
| A job was lost or the worker stopped halfway  | A sweep for memberships that are due                              | Every minute  |
| An event was saved but never finished         | A sweep for unfinished events                                     | Every minute  |
| A webhook never arrived                       | Reading the provider's own payment history                        | Every hour    |
| The bot lost a permission                     | A health check of each community                                  | Every hour    |
| Somebody is inside without paying, or missing | The gap check, which compares real members with the expected list | Every 6 hours |

The gap check has a safety stop. If it would remove more than 20 people or 5% of the community, whichever is larger, it stops and asks the creator first. It does not run for WhatsApp.

The creator goes through the list one person at a time: remove, give a free place, or leave as they are. Only people named for removal go. People who were left inside stay on the list and are never removed by a later check, also with automatic removal on. The names are kept in `gap_runs.left_inside`.

On Telegram, bots cannot list a group's members, so the gap check looks up the accounts it knows one by one. It cannot name a stranger it has never seen.

## The main tables

The full schema is in [db/src/schema.ts](../packages/db/src/schema.ts). These tables carry the core flow:

| Table              | What it holds                                                                  |
| ------------------ | ------------------------------------------------------------------------------ |
| `creators`         | People who run communities                                                     |
| `communities`      | One Discord server, Telegram group or WhatsApp group                           |
| `plans`            | What a community sells, and for how long                                       |
| `payment_accounts` | A creator's connected Stripe, Paystack or Stars account                        |
| `members`          | People who buy                                                                 |
| `identities`       | A member's Discord, Telegram or WhatsApp account                               |
| `memberships`      | One person in one community: `desired`, `actual`, paid-until and removal dates |
| `provider_events`  | Every incoming message, saved before it is processed                           |
| `payments`         | The ledger: every payment, gift and imported end date                          |
| `audit_log`        | Who was added or removed, when and why                                         |

Two unique keys make repeats harmless. `provider_events` accepts each message once per source and account, and `payments` accepts each provider payment once.

## Decisions, and what we chose them over

### Calculate access from payments, instead of acting on each webhook

The simpler design adds a member on "payment succeeded" and removes them on "subscription ended". It breaks when a webhook is lost, repeated or late, and all three are normal. Rho calculates access from the full payment record, so the same record always gives the same answer and any missed step can be repeated.

**The cost:** more moving parts, and a short delay between payment and access.

### Two programs, instead of one web app

Discord needs a connection that stays open, and 2,000 removals can fall due in the same minute. Neither fits inside a web request. With a separate worker, a slow platform does not slow the join page, and restarting the website does not stop removals.

**The cost:** two things to deploy and watch. Hosting must support a process that is always running, so request-only hosting is not enough.

### A job queue inside Postgres, instead of Redis or a hosted queue

`pg-boss` keeps jobs in the database we already have, so there is no second system to run, back up or pay for. Jobs are only wake-up calls. The end dates are ordinary rows, so losing every job would delay removals by about a minute, not lose them.

**The cost:** the queue shares the database's capacity. A much larger product might need a separate one, and the small `Queue` interface leaves room for that.

### A shared engine, instead of logic in each app

Both apps need the same operations. If the web app and the worker each had a version, the two could disagree about who has access. The engine holds one version, and the apps stay thin.

### One contract per kind of service, instead of direct calls

The main flows, taking payments and adding or removing people, go through `PaymentProvider` and `CommunityPlatform`. Setup steps and message wording still differ by service in places. The contracts make it possible to add a payment provider for countries Stripe and Paystack do not cover, and to test against simulators.

**The cost:** the services are not really alike. Paystack renewals are charged by our worker, while Stripe and Telegram charge by themselves. The contract states such differences openly, for example with `selfManagedRenewals` and `canListMembers`.

### Simulators, instead of mocked functions

A mock only proves that our code called a function. The simulators are small servers that keep state, so the tests cover real requests, signatures, repeats and outages without accounts or money.

**The cost:** they behave the way we understand the real services to behave. They do not replace the real-service checks in [setup.md](setup.md).

### Telegram Stars only, instead of cards on Telegram

Telegram's developer terms require digital goods and services to be sold in Stars, and bots that use other payment systems can be removed. Each creator owns their own bot because Stars go to the bot's owner. The creator is paid directly and we never hold their money.

### Creators' own Stripe and Paystack accounts, instead of collecting the money ourselves

The creator is the seller and the money goes straight to them. Collecting it ourselves would make us responsible for payouts, refunds, disputes and sales tax. Paystack covers creators in Nigeria, Ghana, Kenya, South Africa and Côte d'Ivoire, where standard Stripe is not available. Paddle was ruled out because its rules forbid selling community access.

### A flat monthly fee, instead of a share of each sale

Stars cannot be split with us automatically, so a percentage would need a separate way to collect it on Telegram. A flat fee works the same on every platform.

### A task list for WhatsApp, instead of automation

The official Groups API allows 8 people per group and cannot add people directly. Unofficial tools can do more, but they put the creator's number at risk of a ban. Payments and reminders are still automatic, and the creator does the adding and removing.

### A renewal window, instead of removal at the exact second

Renewal charges take time and sometimes succeed on a second try. Members on a renewing plan therefore keep access for 24 hours after the paid date, and the creator can choose up to 7 days. Fixed passes end on time, because no payment is pending.

### Extra days move the next charge, instead of only the end date

Paid time is the latest end date we know. If a creator adds 7 days and the card is still charged on the old date, the new month covers those 7 days and the gift is worth nothing. So the charge moves first, and the days are saved only if that worked. Stripe has no "charge later" field, so we set a free period until the new date, without a proration, which is the way its documentation describes. Telegram charges on a fixed day, so there Rho refuses extra days for a renewing plan and suggests a free place.

### Imported members claim their place, instead of being matched by name

A creator who moves an existing community in has a list of names and emails, but usually no account IDs. Until a person claims their place, the bot cannot tell them from a stranger. A name match is not proof, so Rho only shows it as a hint ("Perhaps Kemi Ade from your list") and the creator decides. During the 14 days to claim, no check removes anybody. Those days start when the community opens, because no link works before that.

### TypeScript everywhere, in one repository

The web app, the worker and the rules share the same types, so changing a contract shows every place that must change. Most of the work is waiting for other services, where a faster language would gain little.

### Drizzle, instead of a heavier database layer

The worker depends on specific Postgres features: skipping rows another worker holds, locks per membership and indexes over part of a table. Drizzle stays close to SQL, so these can be written directly and still be type-checked.

### Encryption in the application, instead of only on the disk

Bot tokens, Paystack keys and sign-in tokens would let a thief act as a creator. They are encrypted with AES-256-GCM before they are saved, and the key is kept outside the database, so a leaked backup does not expose them. `ENCRYPTION_KEYS` accepts several keys, so a key can be replaced without losing old values.

**The cost:** if every key is lost, those values cannot be recovered and creators must connect again.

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
