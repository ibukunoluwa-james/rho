# Plan: paid community membership bot

A tool for creators who run paid communities. A member pays, gives their details and is let in. When their paid time ends, they are taken out. No one has to check a list by hand.

Discord and Telegram come first. WhatsApp comes later, in a reduced form, because its official group tools stop at 8 people.

Platform facts were checked on 24 December 2026. Sources are at the end. In this plan, "I" is Claude, doing the build, and "you" is the project owner.

## 1. How it works

1. The creator connects their Discord server or Telegram group and sets a price.
2. The creator shares one join link.
3. The member signs in with their Discord or Telegram account **before** paying, so every payment already belongs to a known account.
4. The payment provider confirms the payment to our server.
5. The tool lets that account in and records the date their paid time ends.
6. Each renewal moves that date forward.
7. When the date passes without a renewal, the tool removes the account and sends a link to rejoin.
8. A separate check compares the real member list with the paid list and fixes any difference. This is what closes the gaps you have today.

### Targets

| What                                      | Target                                                                        |
| ----------------------------------------- | ----------------------------------------------------------------------------- |
| Payment confirmed to Discord access       | Under 1 minute, no extra tap                                                  |
| Payment confirmed to Telegram join button | Under 1 minute, then one tap by the member                                    |
| Cancelled or fixed-term access ends       | Removed within 5 minutes of the end date                                      |
| Automatic renewal fails                   | Removed 24 hours after the end date, if still unpaid                          |
| 2,000 memberships end in the same minute  | All removed within 10 minutes. Measured: 4 to 5 minutes at 20 calls a second  |
| Someone inside without a valid reason     | Found and removed within 24 hours on Discord. See Step 7 for Telegram's limit |

## 2. Main decisions

| Decision           | Choice                                                                                                                          | Reason                                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Telegram payments  | Telegram Stars only                                                                                                             | Telegram's developer terms say digital goods and services must be sold only in Stars. Bots that use other payment systems can be removed. News reports say Telegram warned in November 2026 that it would enforce this. |
| Who receives Stars | Each creator owns their own bot, which our main bot manages                                                                     | Stars go to the account that owns the bot, so the creator is paid directly and we never hold their money.                                                                                                               |
| Discord payments   | Stripe where the creator's country is supported, Paystack for creators in Nigeria, Ghana, Kenya, South Africa and Côte d'Ivoire | Stripe lists those five countries as "extended network", not standard Stripe. Members can pay from other countries in both cases.                                                                                       |
| Who is the seller  | The creator, using their own Stripe or Paystack account                                                                         | The money goes straight to the creator. Refunds, disputes and sales tax are also the creator's responsibility, and the setup screen will say so.                                                                        |
| How we earn        | A flat monthly fee charged to the creator                                                                                       | It works the same on both platforms. Stars cannot be split with us automatically.                                                                                                                                       |
| Paddle             | Not used                                                                                                                        | Its rules list "community access" as something you may not sell.                                                                                                                                                        |
| Failed renewals    | 24-hour window, then removal                                                                                                    | Renewal charges are not instant. Removing people at the exact second would remove members whose payment is still going through. Creators can choose 1 to 7 days.                                                        |

**Known gap:** Discord creators in countries that neither Stripe nor Paystack covers cannot take payments in version 1. The payment code sits behind one shared interface, so a third provider can be added. Any provider must first confirm in writing that it allows paid community access.

## 3. What it is built with

- **Language:** TypeScript on Node.js, in one repository.
- **`apps/web`:** Next.js. Join pages, creator dashboard and the addresses that receive payment and Telegram messages.
- **`apps/worker`:** an always-running process. Holds the Discord connection, adds and removes members, and runs the checks.
- **`packages/core`:** the access rules, with no platform code inside.
- **`packages/payments`:** `stripe`, `paystack`, `stars`.
- **`packages/platforms`:** `discord` (discord.js), `telegram` (grammY), later `whatsapp`.
- **Database:** Postgres, with Drizzle for the schema. The job queue is `pg-boss`, which runs inside Postgres, so there is no second system to maintain.
- **Hosting:** any host that runs two long-lived containers plus managed Postgres with point-in-time backups.

### Data

| Table              | Holds                                                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `creators`         | Login, country, our own billing status                                                                                 |
| `communities`      | Platform, server or group ID, renewal window, removal style                                                            |
| `payment_accounts` | Stripe account ID, or encrypted Paystack keys                                                                          |
| `bots`             | Telegram bot ID and encrypted token                                                                                    |
| `plans`            | Price, currency, length, renewing or fixed-term                                                                        |
| `members`          | Name, email, country                                                                                                   |
| `identities`       | Discord or Telegram user ID, encrypted Discord tokens                                                                  |
| `memberships`      | One per member per community: `paid_through`, `remove_at`, `auto_renew`, `desired` (in/out), `actual` (in/out/unknown) |
| `payments`         | Provider, provider payment ID, amount, currency, period covered, status                                                |
| `provider_events`  | Every incoming payment message, unique on provider, account and event ID                                               |
| `exemptions`       | Staff, bots, guests and gifted members, with an optional end date                                                      |
| `audit_log`        | Every add, removal and failure, with the reason                                                                        |

## 4. The access rules

All adding and removing follows these rules. Payment code never touches a community directly. It only updates `memberships`, and the worker acts on the result.

| Event                   | Result                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| First payment confirmed | `paid_through` = end of the paid period, `desired` = in                                                                  |
| Renewal confirmed       | `paid_through` moves forward                                                                                             |
| Member cancels          | `auto_renew` = off. They stay until `paid_through`                                                                       |
| Renewal fails           | Member is messaged. They stay until the window closes                                                                    |
| Window closes unpaid    | `desired` = out. The old subscription is cancelled and its open invoice voided, so they are not charged while locked out |
| Full refund             | `desired` = out immediately                                                                                              |
| Payment dispute opened  | `desired` = out immediately. Restored if the creator wins and paid time remains                                          |
| Payment arrives late    | `desired` = in. The member is let back in                                                                                |

`remove_at` is worked out in one function:

```text
auto_renew on   ->  remove_at = paid_through + renewal window (24 hours by default)
auto_renew off  ->  remove_at = paid_through
refund/dispute  ->  remove_at = now
exempt          ->  remove_at = none
```

## 5. Build steps

### Step 0. Accounts and open questions

**You do:**

1. Pick a product name and domain.
2. Create a Stripe account with Connect, a Paystack account, a Discord developer team and a main Telegram bot. Turn on two-step verification for each.
3. Ask Stripe to approve the platform. Stripe lists platforms where creators sell content as needing extra review.
4. Open Discord's Developer Policy, Monetization Policy and Premium Apps support article in a browser. These pages block automated reading, so I could not check them. Then ask Discord support: "May our bot give server access to members who paid the server owner through Stripe?"

**I do:** build small throwaway tests for the four things the design depends on:

1. Main bot creates a creator-owned Telegram bot, and the Stars balance shows under the creator's account.
2. A Stars subscription reports its payment, cancellation and failure to our server.
3. Discord adds a test account to a server right after sign-in.
4. A Stripe subscription on a connected account works with local payment methods and local currency display. The same test on Paystack covers a foreign card and a repeat charge.

**Done when:** all four tests pass, or this plan is changed to match what they showed. Discord's written answer is needed before public launch (Step 9), not before building.

### Step 1. Project and database

1. Create the repository structure from section 3, with linting, type checks and tests run on every push.
2. Write the database schema and migrations. Add unique rules so one payment or event can never be counted twice.
3. Encrypt Discord tokens, Telegram bot tokens and Paystack keys (AES-256-GCM), with the key kept outside the database.
4. Set up separate test and live environments, each with its own bots and payment keys.

**Done when:** a fresh copy starts with one command, and both environments deploy.

### Step 2. The access engine

1. Write the rules in section 4 as plain functions: current membership plus event in, new membership out.
2. Write the add and remove jobs. Each one locks the membership row, re-reads `desired`, calls the platform, then saves `actual`.
3. Make every job safe to run twice. "Already in" and "already gone" count as success.
4. Retry temporary failures with growing delays, and obey the wait time Discord or Telegram returns. After 8 tries, show the failure on the creator's dashboard and message them.

**Done when:** tests cover every row in section 4, including duplicate events, events in the wrong order, and a renewal that lands during a removal.

### Step 3. Payments for Discord communities

**Stripe**

1. The creator connects their own Stripe account through Stripe's setup flow.
2. Create prices on that account, and use Stripe Checkout with direct charges. Switch on the local payment methods the creator's account supports.
3. Put our membership ID on the checkout session and the subscription.
4. Handle these messages: `checkout.session.completed`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`.
5. Extend access only on `invoice.paid`, after re-reading the subscription from Stripe and confirming it is active.
6. After a failed renewal, retry the invoice about 4 and 20 hours later, inside the 24-hour window. Send a link to update the card straight away.

**Paystack**

1. The creator enters their own Paystack keys. We test them before saving.
2. The first payment saves a reusable card authorisation. Our worker charges it again at each renewal, with the same retry times.
3. Confirm each payment by asking Paystack's verify endpoint, not by trusting the message alone.

**Both**

1. Check the signature on every message, save it to `provider_events`, reply at once, then process it from the queue.
2. Offer fixed-term passes (30, 90 or 365 days) for people whose payment method cannot renew automatically. Send reminders 7 days, 3 days and 1 day before the end.
3. Every hour, ask each provider for recent payments and process any we missed.

**Done when:** test purchases, renewals, failures, refunds and disputes all produce the right `remove_at`, and a payment whose message was deliberately dropped is recovered within an hour.

### Step 4. Adding paid members on Discord

**Creator setup**

1. The creator installs the bot with these permissions: Create Invite, Manage Roles, Kick Members.
2. The tool creates a "Paid member" role and checks that the bot's own role sits above it. If not, the setup screen shows how to move it.
3. The setup screen asks the creator to delete open invite links. The bot cannot list them itself: that needs the Manage Server permission, which would also let it change the whole server.

**Member joining**

1. The member opens the join link and signs in with Discord. The sign-in asks for `identify`, `email` and `guilds.join`, which lets the bot add them.
2. They confirm name, email and country, then pay.
3. On confirmed payment, the worker calls `PUT /guilds/{server}/members/{user}` with the paid role.
   - `201`: they were added.
   - `204`: they were already in the server, so the worker adds the role with a separate call.
4. The success page watches the status and shows an "Open Discord" button when they are in.

**If adding fails** (sign-in withdrawn, server limit reached, account banned):

1. Refresh the Discord token and try again.
2. If that fails, show the exact reason and what to do: sign in again, leave a server, or contact the creator.
3. A paid member who is still outside after 10 minutes goes on the creator's "Paid but not in" list, with a refund button.

**Done when:** a new account and an account already in the server both get access within a minute of paying, and each failure above shows on the list.

### Step 5. Adding paid members on Telegram

A Telegram bot cannot put someone into a group. The member must tap once to join. The tool controls who is approved.

**Creator setup**

1. In our main bot, the creator taps "Create my bot". Telegram asks them to confirm, and the new bot belongs to them.
2. Our server receives the `managed_bot` update, fetches the token, encrypts it, and sets the webhook with a secret token. The webhook must request `chat_member` by name, because Telegram leaves it out by default.
3. The creator adds their bot to a private supergroup or channel as an admin who can invite and ban users. The tool checks both rights.
4. The bot creates one invite link with join requests switched on. The creator turns off every older link.

**Member joining**

1. The member opens the creator's bot and picks a plan. The bot shows the terms and asks for name, email and country.
2. The bot sends a Stars invoice. Monthly plans use Telegram's own subscription, which is fixed at 30 days and at most 10,000 Stars. Longer plans are one-time payments with an end date.
3. The server answers `pre_checkout_query` after checking the plan is still open.
4. Access starts only on `successful_payment`. We save its `telegram_payment_charge_id`, which refunds need.
5. The bot sends a "Join the group" button.
6. The tap creates a `chat_join_request`. The server approves it only if that exact Telegram ID has paid time left, and declines everyone else. A forwarded link is therefore useless.
7. If they have not tapped, remind them after 10 minutes, 24 hours and 72 hours. Then add them to the "Paid but not in" list.

**Also required:** `/terms`, `/support` and `/paysupport` commands, and refunds through `refundStarPayment`.

**Tell creators early:** Stars are withdrawn through Telegram's Fragment service. Secondary sources report a 21-day wait and a 1,000 Star minimum. Step 0 will confirm this.

**Done when:** a paying account gets in with one tap, an unpaid account using the same link is declined, and Stars appear in the creator's balance.

### Step 6. Removing members when their subscription ends

1. **Warn first.** Members whose plan will not renew get messages 3 days and 1 day before the end. Members with a failed renewal are told at once, with a link to fix it.
2. **Find who is due.** Every minute, the worker runs:

   ```sql
   SELECT id FROM memberships
   WHERE actual <> 'out' AND remove_at <= now()
   ORDER BY remove_at
   LIMIT 200
   FOR UPDATE SKIP LOCKED;
   ```

   This picks up refunds and disputes as well as normal endings, and keeps returning anyone whose removal has not been confirmed. The queue allows one open job per membership, so nobody is processed twice at once. The end date is stored in the database, so a restart or outage delays a removal but cannot lose it.
3. **Check once more.** Ask Stripe or Paystack for the current status, or read the bot's recent Star transactions. If a renewal went through, extend access and stop.
4. **If the provider cannot be reached,** wait and retry for up to 6 hours, and alert us. A provider outage must not remove people who paid. After 6 hours, the creator decides.
5. **Remove.**
   - **Discord:** `DELETE /guilds/{server}/members/{user}`. If the server also has a free area, the creator can choose to remove only the paid role.
   - **Telegram:** `unbanChatMember` with `only_if_banned` left off. In supergroups and channels this removes the person but lets them come back later.
6. **Confirm.** Look the person up again. Set `actual` to out only when the platform says they are gone.
7. **Close the billing.** Cancel the old subscription and void any unpaid invoice.
8. **Send a rejoin link.** Paying again repeats Step 4 or 5. The member's details are already saved.

**Done when:** test memberships ending by cancellation, failed payment, fixed term, refund and dispute are all removed inside the targets in section 1. Stopping the worker for an hour and restarting it must still remove everyone who was due.

### Step 7. The gap check

Steps 4 to 6 react to events. This step assumes some events will be missed.

**Discord**, every 6 hours:

1. Read the full member list, 1,000 people per request. A community of 2,000 takes two or three requests.
2. This needs the Server Members setting in Discord's developer portal, and Discord's approval once the bot is in 100 or more servers.
3. Compare the list with paid and exempt members. Remove people who should not be there, and add people who paid but are missing.

**Telegram**, every 6 hours:

1. Bots cannot download a group's member list. Check each known account one by one with `getChatMember`. At 10 checks a second, 2,000 people take about 3.5 minutes.
2. Between checks, `chat_member` updates report every join. Anyone who enters without paid time is removed at once.
3. Compare the group's total from `getChatMemberCount` with our own count. A difference means unknown people are inside, and the creator is told how many.

**Safety stop:** if one check wants to remove more than 20 people or 5% of the community, whichever is larger, it pauses and asks the creator to approve. Normal end-of-subscription removals in Step 6 are not affected. New communities start in report-only mode until the creator has reviewed the first list.

**Done when:** an unpaid account added by hand is removed, a paid account that went missing is put back once, and the safety stop triggers in a test. When Discord or Telegram reports live that a paid member left, they are not pulled back in, because they may have meant to go. They get a message with a way back and a way to stop renewal, and the creator sees them listed.

### Step 8. Creator dashboard and moving existing members

**Dashboard**

1. Active, ending soon, payment failed, removed, and "Paid but not in".
2. For each member: details, payments, end date and full history.
3. Actions: extend, gift access, exempt, remove, refund, export to CSV.
4. A daily summary: joined, renewed, removed, needs attention.

**Moving a community of about 2,000**

1. The creator uploads a CSV of current members with their paid-until dates. Members already paying elsewhere keep access until that date, then pay through the tool.
2. Everyone gets a "Claim your place" link. Signing in connects their account to their row in the CSV.
3. The claim period is 14 days, with reminders on days 3, 7 and 12.
4. **Discord:** at the end, the tool lists everyone unclaimed. The creator reviews the list and approves the removal.
5. **Telegram:** the bot cannot see quiet members who joined before it did. The reliable way is to open a new private group run by the bot, move claimed members there, and close the old one. Keeping the old group is possible, but unknown members may remain.

**Done when:** a test community with a mix of paid, expired and unknown members ends up with only paid and exempt people inside.

### Step 9. Testing and launch

1. **Automated tests:** all access rules, message signatures, duplicate events and platform errors.
2. **Time tests:** Stripe's test clocks cover months of renewals. Telegram's 30-day period cannot be shortened by us, so simulated updates cover it and one real renewal is watched in the pilot.
3. **Load test:** 2,000 memberships ending in the same minute, against a fake platform that enforces rate limits. Measure how long the queue takes and update the target for bulk endings if needed.
4. **Failure test:** stop the worker, the database and each payment provider in turn. No paying member is removed, and no ended member is forgotten.
5. **Security and privacy:** creators can see only their own members. Members can ask for their data or its deletion. Card details stay with the payment provider.
6. **Pilot:** one Discord and one Telegram community, 20 to 50 members each, through at least one full renewal. Then move the 2,000-member community.
7. **Alerts:** worker stopped, payment messages failing, jobs stuck for over 10 minutes, safety stop triggered, bot lost its permissions.

**Launch only when:** the pilot has gone through a full renewal with no unpaid member left inside and no paid member removed, Stripe has approved the platform, and Discord's answer from Step 0 is in hand. If Discord says no, the Discord payment path has to change before launch.

### Step 10. WhatsApp

WhatsApp's official Groups API allows **8 people per group**, requires an Official Business Account, and cannot add people directly. It can remove people, but only from the small groups it creates. It cannot run a community of 2,000.

Unofficial tools that control a normal WhatsApp account can do more, but they risk the creator's number being banned. This plan does not use them.

**What I would build:**

1. The same payments, details, end dates and reminders, using the member's phone number as their identity.
2. Reminder and rejoin messages through the official WhatsApp Business Platform.
3. A daily list for the creator: people to approve and people to remove, by name and number, with a "Done" button beside each.
4. Repeat reminders until every overdue removal is marked done.

The final tap in WhatsApp stays manual, and the sales page must say so. If Meta raises the limit, that tap can be automated through the same platform interface as the others.

**Done when:** a creator can clear the day's list from their phone, and any overdue removal stays visible until it is done.

## 6. Order and timing

Build in number order. Discord payments and access (Steps 3 and 4) come before Telegram (Step 5), because Discord allows a full test with no tap from the member. Step 6 is finished for Discord first, then Telegram.

Writing the code and tests is the short part: roughly 250,000 tokens, or about 30 minutes of my writing time, plus test runs and fixes. The calendar is set by things I cannot speed up:

- Stripe's platform review and Discord's reply
- Discord's verification and member-list approval, needed as the bot nears 100 servers
- 30 days for the first real Telegram renewal
- 14 days for existing members to claim their place

Start the Step 0 requests first.

## 7. Main risks

| Risk                                                  | What we do                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Discord limits paid access sold outside Discord       | Get a written answer before launch. Payment code is separate, so it can be replaced                          |
| Stars cost more or suit some members less than cards  | Show the Stars price clearly, and let creators offer Discord as the card-friendly option                     |
| A bug removes many paying members                     | Last check with the provider, safety stop, report-only start, full history for restoring people              |
| Bot loses its admin rights                            | Check rights every hour and alert the creator                                                                |
| Creator's token or keys leak                          | Encrypt them, keep them out of logs, replace them from the dashboard                                         |
| A member pays with one account and joins with another | Sign-in comes before payment. The creator can move a membership to another account, and the move is recorded |

## 8. Decisions for you

The plan uses the first option in each case until you say otherwise.

1. **Failed renewal window:** 24 hours, or longer?
2. **Discord removal:** remove from the server, or only remove the paid role?
3. **Our price:** a flat monthly fee per creator. The amount is still to be set.
4. **First pilot:** which creator, and are they on Discord or Telegram?

## 9. Sources

**Read directly**

- [Telegram Bot Developer Terms, section 6.2](https://telegram.org/tos/bot-developers): Stars-only rule and Stars balance
- [Telegram Bot API](https://core.telegram.org/bots/api): managed bots, subscriptions, join requests, removal
- [Telegram Stars payments](https://core.telegram.org/bots/payments-stars) and [bot limits](https://core.telegram.org/bots/faq)
- [Discord server members API](https://docs.discord.com/developers/resources/guild) and [privileged settings](https://docs.discord.com/developers/events/gateway)
- [Stripe subscription messages](https://docs.stripe.com/billing/subscriptions/webhooks), [supported countries](https://stripe.com/global), [seller of record](https://docs.stripe.com/connect/merchant-of-record) and [restricted businesses](https://stripe.com/legal/restricted-businesses)
- [Paddle acceptable use policy](https://paddle.com/support/aup/)
- [WhatsApp Groups API](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups)

**Not confirmed first-hand, to check in Step 0**

- Discord's policy pages (blocked automated reading), including [Premium Apps required support](https://support-dev.discord.com/hc/en-us/articles/23810643331735-Premium-Apps-Required-Support-for-Monetizing-Apps)
- Paystack's rules for foreign cards and repeat charges (its [subscriptions page](https://paystack.com/docs/payments/subscriptions/) was blocked)
- Reports of [Telegram's November 2026 enforcement](https://wisevoter.com/world/2026/11/17/telegram-stars-required-bot-payments) and the Stars withdrawal limits
- Whether Stripe's local currency display works for subscriptions on creators' own accounts
