import { expect, test } from "@playwright/test";

const FAKE = process.env.E2E_FAKE_URL ?? "http://localhost:4100";

test("connect the sources, read a deal's brief, follow a line to its email, and act on it", async ({ page, request }) => {
  test.setTimeout(120_000);
  const tag = String(Date.now());
  await page.goto("/connections");
  for (const [label, secret, account] of [
    ["Private app token", "demo-hubspot-token", "4471902"],
    ["Refresh token", "demo-maya-token", "maya@northpeak.example"],
  ] as const) {
    const form = page.locator("form", { has: page.getByLabel(label) });
    await form.getByLabel(label).fill(secret);
    await form.getByRole("button", { name: "Connect" }).click();
    await expect(page.getByRole("cell", { name: account, exact: true })).toBeVisible();
  }

  await page.goto("/");
  await page.getByRole("link", { name: "Harborline: dispatch rollout" }).click({ timeout: 60_000 });
  // Email text is shown as text, never as HTML.
  const text = `Could you send the plan ${tag}? <b>Thanks</b>`;
  const mail = { from: "Priya Rao <priya.rao@harborline.example>", to: "maya@northpeak.example", subject: "Plan", text };
  expect((await request.post(`${FAKE}/demo/mail`, { data: mail })).status()).toBe(201);
  const step = page.getByRole("region", { name: "Next steps" }).getByRole("listitem").filter({ hasText: tag });
  await expect(step).toContainText("We owe", { timeout: 60_000 });

  await step.getByRole("link", { name: /Priya Rao/ }).click();
  await expect(page.locator("li:target")).toContainText(`plan ${tag}? <b>Thanks</b>`);

  await step.getByRole("button", { name: /^Done/ }).click();
  await expect(step.getByRole("button", { name: /^Undo/ })).toBeVisible();

  await page.getByLabel("Title").fill(`Call ${tag}`);
  await page.getByLabel("Notes or transcript").fill(`Good call.\nNext step: book the site visit ${tag}`);
  await page.getByRole("button", { name: "Add to the deal" }).click();
  await expect(page.getByRole("region", { name: "Next steps" }).getByText(`book the site visit ${tag}`)).toBeVisible({ timeout: 60_000 });
});
