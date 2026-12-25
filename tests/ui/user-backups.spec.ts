import { expect, test } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import { mountDashboard } from "./dashboard-fixture";
import { openView, selectLanguage } from "./shell-actions";

for (const locale of ["en", "pl"] as const) {
  test(`the System view says where export schedules are managed, and asks the controller for none, in ${locale}`, async ({ page }) => {
    const requested: string[] = [];
    page.on("request", request => { requested.push(new URL(request.url()).pathname); });
    const { errors } = await mountDashboard(page);
    if (locale === "pl") await selectLanguage(page);
    await openView(page, "layout.system", locale);
    const part = page.getByRole("region", { name: translate(locale, "userBackups.title"), exact: true });
    await expect(part.getByText(translate(locale, "userBackups.notInDashboard"), { exact: true })).toBeVisible();
    await expect(part.getByRole("button")).toHaveCount(0);
    await expect(part.getByRole("textbox")).toHaveCount(0);
    expect(requested.filter(path => /user[-_]?(backup|export)/.test(path))).toEqual([]);
    expect(errors).toEqual([]);
  });
}
