import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

/**
 * The Text step's automatic reader downloads its engine from a CDN. When that
 * fails (offline, or a network that blocks it) the wizard must say so and carry
 * on: it used to raise the app-wide "Something went wrong in the background"
 * warning, or, when only the language model failed, sit on "Reading…" for good.
 */

// "LET THE HILL TELL" in plain bars, so the test needs no font. Long
// enough that, scaled to the hoop, it stays under the 15mm above which lettering
// is left traced and there is no Text step.
const LETTERS: Record<string, string> = {
  T: "M0 0H30V8H19V50H11V8H0Z",
  H: "M0 0H8V21H22V0H30V50H22V29H8V50H0Z",
  E: "M0 0H28V8H8V21H24V29H8V42H28V50H0Z",
  F: "M0 0H28V8H8V21H24V29H8V50H0Z",
  I: "M0 0H8V50H0Z",
  L: "M0 0H8V42H26V50H0Z",
};
let x = 10;
const WORDS = [..."LET THE HILL TELL"]
  .map((c) => {
    const at = x;
    x += c === " " ? 16 : c === "I" ? 16 : 37;
    return c === " " ? "" : `<path transform="translate(${at} 75)" d="${LETTERS[c]}"/>`;
  })
  .join("");
const ART = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="400" viewBox="0 0 ${x} 200"><g fill="#16234a">${WORDS}</g></svg>`;

async function toTextStep(page: Page) {
  await page.goto("/app");
  await page.getByRole("button", { name: /^close$/i }).first().click();
  await page
    .locator('input[type="file"][accept="image/*"]')
    .first()
    .setInputFiles({ name: "words.svg", mimeType: "image/svg+xml", buffer: Buffer.from(ART) });
  await expect
    .poll(async () => Number(await page.locator("[data-preview]").getAttribute("data-preview-objects")), { timeout: 30000 })
    .toBeGreaterThan(0);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("button", { name: "Next" }).click({ timeout: 5000 });
  await expect(page.getByLabel(/^Text area 1/)).toBeVisible();
}

for (const [what, scriptLoads] of [["nothing loads", false], ["only the engine script loads", true]] as const) {
  test(`text reader, ${what}: asks for the words, no error warning`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.route("https://cdn.jsdelivr.net/**", (route) =>
      scriptLoads && route.request().url().endsWith("/worker.min.js")
        ? route.fulfill({
            body: readFileSync("node_modules/tesseract.js/dist/worker.min.js"),
            contentType: "application/javascript",
            headers: { "access-control-allow-origin": "*" },
          })
        : route.abort(),
    );
    await toTextStep(page);
    await expect(page.getByText(/couldn't load the automatic reader/)).toBeVisible();
    await expect(page.getByText(/Something went wrong/)).toHaveCount(0);
    expect(pageErrors).toEqual([]);
    await page.getByLabel(/^Text area 1/).fill("LET THE HILL TELL");
    await page.getByRole("button", { name: "Add artwork" }).click();
    await expect(page.getByText("LET THE HILL TELL").first()).toBeVisible();
  });
}
