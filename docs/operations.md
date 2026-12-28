# Running Rho

## What to watch

Point an uptime monitor at `https://<your address>/api/health`. It answers 200 when all is well and 503 with a list of problem codes when it is not. This matters because the worker sends the alert emails: if the worker itself is down, only this address can tell you.

The worker also emails `OPERATOR_EMAIL`, at most once every 6 hours for each kind of problem.

| Code                   | What it means                                                                           | What to do                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `worker_stopped`       | The worker has not reported for 3 minutes. Nobody is being added or removed             | Start it. It catches up by itself, and nobody is forgotten                                                         |
| `poll_stopped`         | Payments have not been double-checked for over 2 hours                                  | Look for "A timed task failed" in the worker's log                                                                 |
| `messages_failing`     | Messages from a payment provider or bot arrived but could not be handled for 10 minutes | Look for "A job failed" in the log. The messages are saved and tried again                                         |
| `removals_stuck`       | Somebody should have been out more than 10 minutes ago                                  | Expected for a few minutes when hundreds end together. Otherwise read the log for "Could not bring access in line" |
| `provider_unreachable` | Removals are on hold because Stripe or Paystack does not answer                         | Check their status page. After 6 hours the creator is asked to decide                                              |
| `messages_not_sent`    | More than 5 messages to people failed in the last hour                                  | Check the email settings                                                                                           |
| `database_unreachable` | The web app cannot reach the database                                                   | Check the database                                                                                                 |

Creators get their own messages about things only they can fix, such as a bot that lost its rights or a payment account that needs attention.

## What repairs itself

- **A payment message was lost.** Every subscription that is close to its end is compared with the provider each hour, and again right before anyone is removed.
- **The worker was down.** End dates are in the database. The first pass after a restart finds everyone who is due.
- **Somebody got in or out by hand.** The member check runs every 6 hours. Changes on Discord and Telegram are also seen as they happen.
- **A check wants to remove too many people.** It stops at 20 people or 5% of the community, whichever is larger, and asks the creator. New communities start in report-only mode.

## New versions

1. Back up the database.
2. Run the database update: `node apps/worker/dist/migrate.js`. With compose this happens by itself.
3. Replace the web app, then the worker. Never run two workers for long. Two at once cannot remove a person twice, but both connect to Discord.

## Backups

Everything is in Postgres. Use a host that can restore to any minute of the past week, and try a restore before launch.

After restoring an older copy, start the worker and leave it for an hour. It reads payments again from Stripe and Paystack before it removes anyone whose subscription renews.

Keep `ENCRYPTION_KEYS` apart from the backups.

## Changing the encryption key

Put the new key in front of the old one, with a comma: `ENCRYPTION_KEYS=new,old`. New values use the first key. Leave the old key in place, because older values and claim links still need it.

If a key leaked, connect the bots and Paystack keys again after changing it, and make new tokens at Telegram and Paystack.

## People's data

- Members can download their data or ask for its deletion on their own page (`/me`).
- Deletion removes their name, contact details and sign-ins. Payment amounts and dates stay, because creators need them for their books.
- Card details never reach this server.

## Demo settings

`DEMO_MODE` and the `*_API_BASE` settings send requests to the stand-ins. The programs refuse to start with them on any public address.
