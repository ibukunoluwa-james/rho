import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";

const base = Number(process.env.DEMO_PORT ?? 3500);
const CONTROL = `http://localhost:${base + 100}`;
const DISCORD = `http://localhost:${base + 103}/_sim`;

test.describe.configure({ mode: "serial" });

/** Every page a person sees must fit the screen and stay free of script errors. */
async function newPerson(browser: Browser, width = 1280): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width, height: 860 } })).newPage();
  page.on("pageerror", (err) => problems.push(`${page.url()}: ${err.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`${page.url()}: ${m.text()}`);
  });
  return page;
}
const problems: string[] = [];

async function look(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `.data/ui/${name}.png`, fullPage: true });
  const size = page.viewportSize() ?? { width: 1280, height: 860 };
  // A small phone too, because that is where a badge or a long word breaks the page.
  for (const width of [size.width, 360]) {
    await page.setViewportSize({ ...size, width });
    const overflow = await page.evaluate<number>(
      "document.documentElement.scrollWidth - document.documentElement.clientWidth",
    );
    expect(overflow, `${name} is wider than a screen of ${width}`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize(size);
}

async function control(page: Page, action: string): Promise<void> {
  await page.goto(CONTROL);
  await page.getByTestId(`do-${action}`).click();
  await expect(page.getByTestId("demo-time")).toBeVisible();
}

/** Everybody inside has a Kick button, so this looks at the member list and not at the messages. */
function inServer(page: Page, name: string | RegExp): Locator {
  return page.getByRole("button", { name: typeof name === "string" ? `Kick ${name}` : name });
}

async function joinDiscord(page: Page, name: string, plan: string): Promise<void> {
  await page.goto(CONTROL);
  await page.getByRole("link", { name: "Join Night Runners on Discord" }).click();
  await look(page, `join-${name}`);
  await page.getByTestId("continue-discord").click();
  await page.getByTestId("new-user-name").fill(name);
  await page.getByTestId("authorize").click();
  await expect(page.getByTestId("signed-in-as")).toContainText(name);
  await payDiscord(page, name, plan);
}

async function payDiscord(page: Page, name: string, plan: string): Promise<void> {
  // What is missing is said at the field, in our own words.
  await page.getByTestId("join-pay").click();
  await expect(page.getByTestId("form-error")).toHaveText("Please choose a plan.");
  await page.getByTestId("plan-choice").filter({ hasText: plan }).click();
  await page.getByTestId("join-name-field").fill(name);
  await page.getByTestId("join-email").fill(`${name}@demo.test`);
  await page.getByTestId("join-country").selectOption({ label: "Kenya" });
  await page.getByTestId("join-agree").check();
  await expect(page.getByTestId("form-error")).toHaveCount(0);
  await look(page, `join-form-${name}`);
  // The price stands on the button, because the plan is out of sight on a phone.
  await expect(page.getByTestId("join-pay")).toContainText("Continue to pay $");
  await page.getByTestId("join-pay").click();
  // Going back must not change the plan behind their back.
  await page.getByTestId("cancel").click();
  await expect(page.getByTestId("join-note")).toContainText("Nothing was charged");
  await expect(page.getByTestId("plan-choice").filter({ hasText: plan }).getByRole("radio")).toBeChecked();
  await page.getByTestId("join-agree").check();
  await page.getByTestId("join-pay").click();
  await page.getByTestId("pay").click();
}

let maya: Page;
let creator: Page;
let hands: Page;

test("a new member pays and is inside the Discord server without another step", async ({ browser }) => {
  hands = await newPerson(browser);
  maya = await newPerson(browser, 390);
  await joinDiscord(maya, "maya", "Monthly");
  await expect(maya.getByTestId("open-discord")).toBeVisible({ timeout: 60_000 });
  await look(maya, "status-inside");
  await hands.goto(DISCORD);
  await expect(inServer(hands, "maya")).toBeVisible();
});

test("the creator sees everybody, can open a member and gift time", async ({ browser }) => {
  creator = await newPerson(browser);
  await creator.goto(CONTROL);
  await creator.getByTestId("open-dashboard").click();
  await creator.getByTestId("verify-signin").click();
  await expect(creator.getByTestId("community").first()).toBeVisible();
  await look(creator, "dashboard");
  await creator.getByRole("link", { name: "Night Runners" }).click();
  // 23 people joined over five weeks. One ran out, one got a refund, and Maya came in just now.
  await expect(creator.getByTestId("count-active")).toContainText("22");
  await expect(creator.getByTestId("count-removed")).toContainText("2");
  await expect(creator.getByTestId("count-payment_failed")).toContainText("1");
  // One window for each of the 24, and one for each person who never paid.
  await expect(creator.getByTestId("building").locator(".pane")).toHaveCount(26);
  await expect(creator.getByTestId("coming-days")).toBeVisible();
  await look(creator, "community");
  await creator.getByTestId("tab-members").click();
  await expect(creator.getByTestId("member-row")).toHaveCount(24);
  await look(creator, "members");
  await creator.getByTestId("member-link").filter({ hasText: "maya" }).click();
  await expect(creator.getByTestId("member-status")).toBeVisible();
  await expect(creator.getByTestId("payments")).toContainText("12");
  await look(creator, "member");
  for (const name of ["attention", "plans", "import", "setup", "settings"]) {
    await creator.getByTestId(`tab-${name}`).click();
    await expect(creator).toHaveURL(new RegExp(`/${name}$`));
    await expect(creator.getByRole("heading").first()).toBeVisible();
    await look(creator, name);
  }
});

test("a mistake is explained at its field, and a free place is asked about first", async () => {
  await creator.getByTestId("tab-plans").click();
  const form = creator.getByTestId("plan-form");
  await form.getByTestId("plan-name").fill("Tiny");
  // A comma means the same as a point, and the form reads the price back before anybody pays it.
  await form.getByTestId("plan-price").fill("12,50");
  await expect(form.getByTestId("plan-preview")).toContainText("Members pay $12.50 every month");
  await form.getByTestId("plan-price").fill("0.10");
  await form.getByTestId("plan-save").click();
  await expect(form.getByTestId("form-error")).toContainText("Stripe takes at least $0.50");
  await expect(form.getByTestId("plan-price")).toBeFocused();
  await expect(form.getByTestId("plan-price")).toHaveAttribute("aria-invalid", "true");

  await creator.getByTestId("tab-members").click();
  await creator.getByTestId("member-link").filter({ hasText: "maya" }).click();
  await creator.getByTestId("fold-gift").locator("summary").click();
  await creator.getByTestId("gift").click();
  await creator.getByTestId("gift-date").check();
  await creator.getByTestId("gift-confirm").click();
  await expect(creator.getByTestId("form-error")).toContainText("last day");
  await look(creator, "gift");
  await creator.getByTestId("gift-always").check();
  await creator.getByTestId("gift-stop").uncheck();
  await creator.getByTestId("gift-confirm").click();
  await expect(creator.getByTestId("free-place-notice")).toContainText("no end date");
  // And back, so the next tests find the same people as before. The section is still open.
  await creator.getByTestId("exemption-end").click();
  await creator.getByTestId("exemption-end-confirm").click();
  await expect(creator.getByTestId("free-place-notice")).toHaveCount(0);
});

test("the member check lists people who never paid, and removes them once it is switched on", async () => {
  const checkNow = async () => {
    await creator.getByTestId("check-run").click();
    await expect(async () => {
      await creator.reload();
      await expect(creator.getByText("Running now.")).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 40_000 });
  };
  await creator.getByTestId("tab-checks").click();
  await checkNow();
  await look(creator, "check");
  // One stays as a guest, the other goes.
  await creator.getByRole("group", { name: "old_friend" }).getByLabel("Let stay").check();
  await expect(creator.getByTestId("check-approve")).toHaveText("Let 1 person stay");
  await creator.getByRole("group", { name: "sneaky_sam" }).getByLabel("Remove").check();
  await expect(creator.getByTestId("check-approve")).toHaveText("Remove 1 person");
  await creator.getByTestId("check-approve").click();
  await expect(creator.getByTestId("going")).toHaveText("sneaky_sam");
  await expect(creator.getByTestId("staying")).toHaveText("old_friend");
  await creator.getByTestId("check-approve-confirm").click();
  await hands.goto(DISCORD);
  await expect(inServer(hands, "sneaky_sam")).toHaveCount(0, { timeout: 40_000 });
  await expect(inServer(hands, "old_friend")).toBeVisible();
  // Switched on, the next stranger goes without anybody being asked.
  await creator.getByTestId("mode-on").click();
  await creator.getByTestId("mode-on-confirm").click();
  await expect(creator.getByTestId("mode-off")).toBeVisible();
  await control(hands, "stranger");
  await checkNow();
  await hands.goto(DISCORD);
  await expect(inServer(hands, /stranger/)).toHaveCount(0, { timeout: 40_000 });
  await expect(inServer(hands, "old_friend")).toBeVisible();
});

test("a member who turns off renewal keeps the paid time, then is removed and can rejoin", async () => {
  await maya.getByTestId("renewal-off").click();
  await maya.getByTestId("renewal-off-confirm").click();
  await expect(maya.getByTestId("ends-at")).toBeVisible();
  await control(hands, "week");
  await maya.reload();
  await expect(maya.getByTestId("open-discord")).toBeVisible();
  await control(hands, "month");
  // Signing in lasts 30 days, so five weeks later she is asked who she is.
  const status = maya.url();
  await expect(async () => {
    await maya.goto(status);
    await expect(maya.getByTestId("continue-discord")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await maya.getByTestId("continue-discord").click();
  await maya.getByTestId("user-maya").check();
  await maya.getByTestId("authorize").click();
  await maya.waitForURL(/\/join\//);
  await expect(async () => {
    await maya.goto(status);
    await expect(maya.getByTestId("buy-again")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 60_000 });
  await look(maya, "status-ended");
  await hands.goto(DISCORD);
  await expect(inServer(hands, "Amara")).toBeVisible();
  await expect(inServer(hands, "maya")).toHaveCount(0);
  await hands.goto(`http://localhost:${base}/dev/mail`);
  await expect(hands.getByTestId("mail-subject").first()).toBeVisible();
  await look(hands, "mail");
  await maya.getByTestId("buy-again").click();
  await payDiscord(maya, "maya", "Monthly");
  await expect(maya.getByTestId("open-discord")).toBeVisible({ timeout: 60_000 });
  await hands.goto(DISCORD);
  await expect(inServer(hands, "maya")).toBeVisible();
});

test("a Telegram member pays with Stars and gets in through the join button", async ({ browser }) => {
  const nia = await newPerson(browser);
  await nia.goto(CONTROL);
  const link = await nia.getByRole("link", { name: "Join Chess Club on Telegram" }).getAttribute("href");
  await nia.goto(`http://localhost:${base + 104}/`);
  await nia.getByTestId("new-user-name").fill("nia");
  await nia.getByTestId("create-user").click();
  await expect(nia.getByTestId("user-select")).toContainText("nia");
  await nia.goto(link ?? "");
  const messages = nia.getByTestId("messages");
  await expect(messages).toContainText("Chess Club");
  await messages.getByRole("button", { name: "I agree" }).last().click();
  for (const [question, answer] of [
    ["What is your email address?", "nia@demo.test"],
    ["Which country are you in?", "Kenya"],
  ] as const) {
    await expect(messages).toContainText(question);
    await nia.getByPlaceholder("Message").fill(answer);
    await nia.getByRole("button", { name: "Send" }).click();
  }
  await messages
    .getByRole("button", { name: /90-day pass/ })
    .last()
    .click();
  await look(nia, "telegram-plans");
  // Some steps open the payment straight away, others ask one more question first.
  const pay = nia.getByTestId("invoice-pay");
  await expect(async () => {
    if (!(await pay.isVisible()))
      await messages
        .getByRole("button", { name: /agree|pay|continue|stars/i })
        .last()
        .click({ timeout: 1_000 });
    await expect(pay).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await pay.click();
  await messages.getByRole("button", { name: /join/i }).last().click();
  await nia.getByTestId("join-confirm").click();
  await expect(nia.getByTestId("messages")).toContainText(/you're in|welcome/i);
  await look(nia, "telegram-inside");
});

test("no page had a script error", () => {
  expect(problems).toEqual([]);
});
