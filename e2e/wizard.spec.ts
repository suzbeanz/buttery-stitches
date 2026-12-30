import { test, expect, type Page } from "@playwright/test";

/** The image wizard's buttons: always in reach, and safe from slips of the thumb. */
const BADGE = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 80 80"><circle cx="40" cy="40" r="36" fill="#1d4e89"/><circle cx="40" cy="40" r="28" fill="#f2c14e"/><path d="M40 18L58 52H22Z" fill="#c8553d"/></svg>`;

async function openWizard(page: Page) {
  await page.goto("/app");
  await page.getByRole("button", { name: /^close$/i }).first().click();
  await page
    .locator('input[type="file"][accept="image/*"]')
    .first()
    .setInputFiles({ name: "badge.svg", mimeType: "image/svg+xml", buffer: Buffer.from(BADGE) });
  await expect(page.getByRole("button", { name: "Next" })).toBeEnabled({ timeout: 30000 });
}

test("Next stays on screen, and nothing runs off the side", async ({ page }) => {
  await openWizard(page);
  const vp = page.viewportSize()!;
  for (const name of ["Next", "Add artwork"]) {
    const b = (await page.getByRole("button", { name }).boundingBox())!;
    expect(b.y + b.height).toBeLessThanOrEqual(vp.height);
    expect(b.height).toBeGreaterThanOrEqual(44);
    expect(b.x + b.width).toBeLessThanOrEqual(vp.width);
    const dialog = page.getByRole("dialog").last();
    expect(await dialog.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
    if (name === "Next") await page.getByRole("button", { name }).click();
  }
});

test("a double tap on Next moves one step; a tap outside closes nothing", async ({ page }) => {
  await openWizard(page);
  const b = (await page.getByRole("button", { name: "Next" }).boundingBox())!;
  await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2);
  await expect(page.getByText(/Colors found/)).toBeVisible();
  await page.mouse.click(2, 2);
  await expect(page.getByText(/Colors found/)).toBeVisible();
  await page.getByRole("button", { name: "Add artwork" }).click();
  await expect(page.getByText(/Colors found/)).toHaveCount(0);
});
