import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openBotPanelTab,
  signup,
} from "./helpers";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

/**
 * E2E has no Feishu access, so the chat app RPCs are fulfilled with fixture data.
 * The settings row and the code dialog render as they would against a live server.
 */
test("a bot that is not primary lists WeChat disabled, then opens its own Feishu code", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `bot-feishu-${stamp}@rakazo.test`, "password12", "Feishu Link");
  await completeOnboarding(page);
  await createNamedBot(page, "Research");

  const json = (body: unknown) => ({
    contentType: "application/json",
    body: JSON.stringify({ json: body }),
  });
  let started: unknown;
  await page.route("**/rpc/messaging/chatTools/list", (route) => route.fulfill(json([])));
  await page.route("**/rpc/messaging/chatTools/start", (route) => {
    started = route.request().postDataJSON();
    return route.fulfill(
      json({
        loginId: "login-e2e",
        image: "https://open.feishu.cn/page/cli?user_code=e2e",
        url: "https://open.feishu.cn/page/cli?user_code=e2e",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
    );
  });
  await page.route("**/rpc/messaging/chatTools/poll", (route) =>
    route.fulfill(json({ status: "wait" })),
  );

  await openBotPanelTab(page, "Advanced");
  const settings = page.getByTestId("bot-settings");
  const row = settings.getByTestId("chat-tool-link");
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Link", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: /^WeChat/ })).toBeDisabled();
  await captureScreenshot(page, testInfo, "bot-chat-app-list");
  await dialog.getByRole("button", { name: "Feishu", exact: true }).click();
  await expect(dialog.getByRole("img", { name: "Chat app code" })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Open in browser" })).toHaveAttribute(
    "href",
    "https://open.feishu.cn/page/cli?user_code=e2e",
  );
  expect(JSON.stringify(started)).toContain('"provider":"feishu"');

  await captureScreenshot(page, testInfo, "bot-feishu-link");

  let connected: unknown;
  await page.route("**/rpc/messaging/chatTools/connect", (route) => {
    connected = route.request().postDataJSON();
    return route.fulfill(
      json({
        link: {
          provider: "feishu",
          address: "cli_a1b2c3d4e5f67890",
          botId: "bot-e2e",
          dmLinked: false,
        },
        linkCode: "ABCD-1234",
        linkCodeExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
    );
  });

  await dialog.getByRole("button", { name: "Use existing app", exact: true }).click();
  await dialog.getByLabel("App ID").fill("cli_a1b2c3d4e5f67890");
  await dialog.getByLabel("App Secret").fill("fake-secret-value");
  await captureScreenshot(page, testInfo, "bot-feishu-credentials");
  await dialog.getByRole("button", { name: "Link", exact: true }).click();
  await expect(dialog.getByText("ABCD-1234")).toBeVisible();
  expect(JSON.stringify(connected)).toContain('"appId":"cli_a1b2c3d4e5f67890"');
  await captureScreenshot(page, testInfo, "bot-feishu-dm-code");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(row.getByTestId("chat-tool-linked-feishu")).toBeVisible();
  await expect(row.getByRole("button", { name: "Link DMs", exact: true })).toBeVisible();
});
