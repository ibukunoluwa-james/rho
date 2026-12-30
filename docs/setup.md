# Setting Rho up

Do the parts you need. A service with empty settings is switched off, and creators do not see it.

Use separate accounts, bots and keys for testing and for the live product. Never point a test server at live keys.

In this guide, `https://rho.example` stands for your own address.

## 1. The server

You need two programs running all the time, the web app and the worker, and one Postgres database (version 15 or newer).

1. Copy `.env.example` to `.env`.
2. Set `APP_URL` to your public address. It must start with `https://`.
3. Create the encryption key and put it in `ENCRYPTION_KEYS`:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

   Keep a copy somewhere safe and away from the database. Without it, every connected bot, Paystack key and Discord sign-in has to be connected again.
4. Set `SMTP_URL` and `MAIL_FROM`. Creators sign in with a link sent by email, so email must work.
5. Set `OPERATOR_EMAIL` to the address that should get alerts.
6. Set `OPERATOR_NAME` and `SUPPORT_EMAIL`. The privacy page and the foot of every page show them. Put the address of your own terms in `TERMS_URL`. Rho does not come with terms, so write them before you take real payments, and read the privacy page to see if your country asks for more.

**On one machine:** add `POSTGRES_PASSWORD=<letters and digits>` to `.env`, then run `docker compose up -d --build`. Put something that handles https in front of port 3000.

**On a hosting service:** the `Dockerfile` builds both programs.

| Program         | Build target | Command                                                                  | Notes                                                                    |
| --------------- | ------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Web app         | `web`        | already set                                                              | Port 3000. You can run several                                           |
| Worker          | `worker`     | already set                                                              | Exactly one. It needs no public address. Port 3001 answers health checks |
| Database update | `worker`     | `node apps/worker/dist/migrate.js` with `MIGRATIONS_DIR=/app/migrations` | Run before each new version starts                                       |

The worker holds a connection to Discord and runs the timetable, so it must not sleep. Services that stop a program when no requests come in will not work for it.

If the database offers both a direct and a pooled address, give the worker the direct one.

## 2. Discord

In the [Discord developer portal](https://discord.com/developers/applications), create an application. Use a team, so more than one person can reach it.

1. **OAuth2:** copy the client ID and client secret to `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`. Add this redirect: `https://rho.example/api/auth/discord/callback`
2. **Bot:** create a token and put it in `DISCORD_BOT_TOKEN`. Switch on **Server Members Intent**. Leave the other two intents off.
3. **Bot:** leave "Public Bot" on, or creators cannot add it.

The bot asks for three permissions: create invites, manage roles and kick members. Creators do not have to set anything up in the portal.

Once the bot is in 100 servers, Discord has to approve it and the Server Members setting. Apply early.

## 3. Telegram

1. Talk to [@BotFather](https://t.me/BotFather) and create the main bot. Put its token in `TELEGRAM_BOT_TOKEN` and its name, without the @, in `TELEGRAM_BOT_USERNAME`.
2. In BotFather's settings for this bot, allow it to manage other bots. With this on, a creator gets their own bot with two taps. Without it, creators make a bot in BotFather and paste its token.
3. Put any long random text (letters and digits) in `TELEGRAM_WEBHOOK_SECRET`.

The worker tells Telegram where to send messages each time it starts. There is nothing to enter by hand.

Every creator has a bot of their own, because Telegram pays Stars to the owner of the bot that sold them.

Creators turn their Stars into money through Fragment, not through Rho. [Telegram's terms](https://telegram.org/tos/bot-developers) (section 6.2.4) name about $0.013 for each Star and a wait of up to 21 days. The lowest amount is 1,000 Stars. Rho shows these figures on the setup and plan pages. If Telegram changes them, change `STAR_IN_USD` in `packages/core/src/money.ts` and the text in the setup page.

## 4. Stripe

Creators connect their own Stripe account and are paid directly. You never hold their money.

1. Switch on Connect in your Stripe account and finish the platform profile. Stripe reviews platforms like this one, so do it early.
2. Put your secret key in `STRIPE_SECRET_KEY`.
3. Add a webhook that listens to **connected accounts**, with the address `https://rho.example/api/webhooks/stripe` and these events. Put its signing secret in `STRIPE_CONNECT_WEBHOOK_SECRET`.
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `invoice.payment_action_required`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `customer.subscription.paused`
   - `customer.subscription.resumed`
   - `charge.refunded`
   - `charge.dispute.created`
   - `charge.dispute.updated`
   - `charge.dispute.closed`
   - `charge.dispute.funds_withdrawn`
   - `charge.dispute.funds_reinstated`

**Your own fee.** To charge creators a flat monthly fee, create a product with a monthly price and put the price ID (`price_…`) in `STRIPE_PLATFORM_PRICE_ID`. Add a second webhook for **your own account**, with the address `https://rho.example/api/webhooks/stripe-platform` and these events. Its secret goes in `STRIPE_PLATFORM_WEBHOOK_SECRET`. `TRIAL_DAYS` is how long a new creator can use Rho before paying. They get a message three days before it ends. When it ends without a subscription, nobody new can join their communities, and they are told so. Their members keep their access, and removals keep running. In Stripe's customer portal settings, let customers change their payment method and cancel, because creators manage this fee there.

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `customer.subscription.paused`
- `customer.subscription.resumed`
- `invoice.paid`
- `invoice.payment_failed`

## 5. Paystack

Set `PAYSTACK_ENABLED=true`. There is no key of yours to add. Each creator pastes their own secret key in their account page, and Rho shows them the webhook address to copy into their Paystack settings.

Paystack has to allow international payments on the creator's account before cards from other countries work.

## 6. WhatsApp

You need a number on the [WhatsApp Business Platform](https://developers.facebook.com/docs/whatsapp/cloud-api). A number that is in use in the normal WhatsApp app cannot be used at the same time.

Without these settings nobody can prove a phone number, so WhatsApp cannot be chosen for a new community and the front page does not mention it.

1. Fill in `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN` (a permanent system user token), `WHATSAPP_APP_SECRET` and `WHATSAPP_BUSINESS_NUMBER`.
2. Put any long random text in `WHATSAPP_VERIFY_TOKEN`. In the Meta app, set the webhook to `https://rho.example/api/webhooks/whatsapp` with the same text, and subscribe to `messages`.
3. WhatsApp only allows free text within 24 hours of a person's last message. For reminders after that, submit a template with a body that has one variable, `{{1}}`, and put its name in `WHATSAPP_TEMPLATE`. Without one, members get their reminders by email.

## 7. Check it before real people pay

Everything here was built and tested against stand-ins for these services, not against the services themselves. Do each of these once with test accounts, and write down anything that differs.

- [ ] Discord: join with a second account and a Stripe test card. You are in the server within a minute, with the role.
- [ ] Discord: refund that payment. The account is removed within 5 minutes and gets a message.
- [ ] Discord: pause invites in the server settings, then join again. The bot should still be able to add people.
- [ ] Telegram: make a creator bot from the main bot. Pay with a small number of Stars, tap the join button, get in.
- [ ] Telegram: refund the Stars. The account is removed.
- [ ] Telegram: check that the Stars show up in the creator's balance, and that the payout figures above are still right.
- [ ] Stripe: a subscription with a [test clock](https://docs.stripe.com/billing/testing/test-clocks) renews, then fails, then ends.
- [ ] Stripe: a member from another country sees their own currency.
- [ ] Paystack: first payment, automatic renewal and refund on a test key. Then one foreign card on a live key.
- [ ] WhatsApp: prove a phone number, get a reminder inside the 24 hours and one outside it.
- [ ] Stop the worker for an hour while someone's time ends. Start it. They are removed.
- [ ] `https://rho.example/api/health` answers `{"ok":true}`, and your uptime monitor is watching it.
