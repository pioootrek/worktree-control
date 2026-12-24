import type { Page } from "@playwright/test";

export async function openSection(page: Page, name: "Tests" | "Resources", width: number) {
  if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
  await page.getByRole("navigation").getByRole("button", { name, exact: true }).click();
}
