# Rho

Rho runs paid communities. Members pay on a join page, get into the creator's Discord server or Telegram group by themselves, and are taken out when their paid time ends. WhatsApp communities get the same payments and reminders, but the creator adds and removes people by hand from a daily list, because WhatsApp does not let a tool do it.

`Rho` is a working name. Change it with `APP_NAME`.

## Try it

You need Node 24 or newer. Nothing else: the demo runs its own database and stand-ins for Stripe, Paystack, Discord and Telegram, so no account is needed and no money moves.

```sh
npm install
npm run demo
```

The demo prints a control page. From there you can open the creator dashboard, join as a member, pay with a test card, jump forward in time and watch the removals happen.

## Work on it

```sh
npm run dev      # web app and worker with your own settings from .env
npm run check    # style, types and all tests
npm run test:ui  # clicks through the demo in a real browser
npm run load     # how long 2,000 removals in the same minute take
npm run build
```

`npm run dev` creates `.env` for you on the first run. Services you have not filled in are switched off. [docs/setup.md](docs/setup.md) explains where every value comes from.

## How it is put together

| Folder                | What it does                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `apps/web`            | Join pages, the creator dashboard, the member's own page, and the addresses payment providers and bots call |
| `apps/worker`         | Adds and removes people, renews, reminds, checks and repairs. Holds the live connection to Discord          |
| `packages/core`       | The access rules, without any database or network                                                           |
| `packages/engine`     | Everything between the rules and the outside world: payments in, access out                                 |
| `packages/payments`   | Stripe, Paystack and Telegram Stars                                                                         |
| `packages/platforms`  | Discord, Telegram and WhatsApp                                                                              |
| `packages/db`         | Tables, migrations and encryption                                                                           |
| `packages/simulators` | The stand-ins used by the demo and the tests                                                                |

One idea holds it together. Payment messages are only ever turned into rows in `payments`. From those rows, `decideAccess` works out until when somebody has paid and whether they should be inside. The worker then makes Discord or Telegram match. If a message is lost, a job fails or the server is down, the next pass works out the same answer from the same rows, so nothing depends on one message arriving.

- The rules: [packages/core/src/access.ts](packages/core/src/access.ts)
- What makes the platform match: [packages/engine/src/access.ts](packages/engine/src/access.ts)
- What runs when: [packages/engine/src/timetable.ts](packages/engine/src/timetable.ts)

## Running it for real

- [docs/setup.md](docs/setup.md): accounts, settings and putting it online
- [docs/operations.md](docs/operations.md): what to watch, what each alert means, and how to repair things
- [docs/architecture.md](docs/architecture.md): how the code is organised, and the rules it follows
- [plan.md](plan.md): the decisions behind it, and what has to be true before launch
