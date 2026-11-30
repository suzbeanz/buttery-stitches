import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/**
 * Full-page accessibility scan with axe-core in a real browser — this is where
 * the checks that need layout (color contrast) and a single-page landmark
 * structure run, complementing the jsdom component-level axe tests
 * (src/test/a11y.dom.test.tsx). Runs on every configured project (desktop +
 * mobile viewports).
 */

async function scan(page: import("@playwright/test").Page) {
  return new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
}

test("home page has no serious or critical a11y violations", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Buttery Stitches")).toBeVisible();
  const results = await scan(page);
  const serious = results.violations.filter(
    (v) => v.impact === "serious" || v.impact === "critical",
  );
  expect(serious, JSON.stringify(serious, null, 2)).toEqual([]);
});

test("studio has no serious or critical a11y violations", async ({ page }) => {
  await page.goto("/app");
  await expect(page.getByText(/Let's make something/i)).toBeVisible();
  const results = await scan(page);
  const serious = results.violations.filter(
    (v) => v.impact === "serious" || v.impact === "critical",
  );
  expect(serious, JSON.stringify(serious, null, 2)).toEqual([]);
});

test("the digitize wizard has no serious or critical a11y violations on any step", async ({ page }) => {
  // Synthetic users' axe runs found captions at 2.64:1 and legends at 2.7:1
  // on every wizard step.
  await page.goto("/app");
  await page.getByRole("button", { name: /^close$/i }).first().click();
  await page
    .locator('input[type="file"][accept="image/*"]')
    .first()
    .setInputFiles({
      name: "two.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect x="10" y="10" width="180" height="80" fill="#c8102e"/><circle cx="100" cy="150" r="42" fill="#16234a"/></svg>`,
      ),
    });
  await page.waitForSelector("[data-wizard-step]", { timeout: 30000 });
  await expect
    .poll(async () => Number(await page.locator("[data-preview]").getAttribute("data-preview-objects")), { timeout: 30000 })
    .toBeGreaterThan(0);
  const check = async (step: string) => {
    // Measure the settled UI, not a frame of a fade-in.
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
    const results = await scan(page);
    const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious, `${step}: ${JSON.stringify(serious.map((v) => ({ id: v.id, nodes: v.nodes.slice(0, 4).map((n) => [n.target, n.failureSummary]) })), null, 2)}`).toEqual([]);
  };
  await check("Image step");
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText(/Colors found/)).toBeVisible();
  await check("Colors step");
  // The export panel, with a design loaded (it held a select and buttons
  // inside role=menu — critical — and captions at 2.6:1).
  const add = page.getByRole("button", { name: /Add artwork/ });
  await expect(add).toBeEnabled({ timeout: 30000 });
  await add.click();
  await page.getByRole("button", { name: "Export a machine file" }).click();
  await expect(page.getByRole("dialog", { name: "Export options" })).toBeVisible();
  await check("Export panel");
});
