import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { SIGN_OUT_ATTEMPT_TIMEOUT_MS, SIGN_OUT_UNCONFIRMED_KEY } from "../../src/features/account/use-account-session";
import { mockWebAuthn, mountAccount, type AccountFixture, type FixtureRawAnswer } from "./account-fixture";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { storageKey } from "../../src/lib/browser-storage";
import { accountOperationsFixture, answerAccountOperation, LONG_LABEL, publicError, SELF_ID, tokenIdOf, type AccountOperationsFixture } from "./account-operations-fixture";
import { isCoordinationOperation, secretPlacement } from "./coordination-fixture";
import { dashboardFixture, mountDashboard } from "./dashboard-fixture";
import { mainNavigation, openView, selectLanguage } from "./shell-actions";
import {
  administrator, en, expectOnlyTabBinding, expectSignInNotice, LIST_READ, openSecurity, signInNotice, signOut, STATUS_READ, unauthenticatedRead, workspace, WORKTREES_READ,
} from "./account-support";
import { refreshList, settle } from "./account-projects-support";
import { accessibilityFaults, keptByBrowser } from "./view-checks";

/** An input held across the change that removes or empties it. */
type HeldNode = Awaited<ReturnType<Locator["elementHandle"]>>;

test("rejects a wrong password and signs in with the right one without storing any credential", async ({ page }) => {
  const fixture = await mountAccount(page);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();

  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).pressSequentially("wrong-password");
  // The typed password is the input's live value only: React writes no `value` attribute, so the serialized page holds none.
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("wrong-password");
  expect(await page.getByLabel("Password", { exact: true }).getAttribute("value")).toBeNull();
  expect(await pageText(page)).not.toContain("wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Sign-in failed. Check the credentials and try again.")).toBeVisible();
  expect(await pageText(page)).not.toContain("wrong-password");
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();

  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(workspace(page)).toBeVisible();
  await expect(workspace(page)).toContainText(en("strip.unclaimed"));

  // The cookie is the sole authority: no token is stored or sent as a header; the tab keeps only its coordination handle.
  await expectOnlyTabBinding(page, fixture);
  const apiRequests = fixture.requests.filter(request => request.path !== "/api/auth/status");
  expect(apiRequests.length).toBeGreaterThan(0);
  expect(apiRequests.every(request => request.authorization === null)).toBe(true);
  expect(fixture.errors).toEqual([]);
});

test("completes the TOTP challenge after a password sign-in", async ({ page }) => {
  await mountAccount(page, { totpCode: "123456" });
  // Each step starts in its first field.
  await expect(page.getByLabel("Email address")).toBeFocused();
  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Verification code" })).toBeVisible();
  await expect(page.getByLabel("TOTP code")).toBeFocused();

  await page.getByLabel("TOTP code").fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(workspace(page)).toBeVisible();
});

test("a sign-in password hidden with the page is emptied in the same node and in what a submit sends, and ordinary renders keep it", async ({ page }) => {
  const fixture = await mountAccount(page);
  const email = page.getByLabel("Email address");
  const password = page.getByLabel("Password", { exact: true });
  const secret = "typed-before-hiding";
  const signIns = () => fixture.requests.filter(request => request.path === "/api/auth/sign-in/email").map(request => (request.body as { password?: unknown }).password);
  const isTheField = (node: HeldNode) => node!.evaluate(element => element === document.getElementById("account-password"));
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();

  // Ordinary renders (every keystroke in the email field) keep the typed password in the same uncontrolled node.
  await password.pressSequentially(secret);
  const node = await password.elementHandle();
  await email.fill("user@example.com");
  await expect(password).toHaveValue(secret);
  expect(await isTheField(node)).toBe(true);
  expect(await password.getAttribute("value")).toBeNull();
  expect(await pageText(page)).not.toContain(secret);

  // A page kept for Back and Forward keeps its nodes: hiding it empties that very node, still attached.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([true, ""]);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(password).toHaveValue("");
  expect(await isTheField(node)).toBe(true);
  // The state a submit sends was emptied too. A probe value written without an input event never reaches that state,
  // so the request shows the state itself: empty, never the password typed before the page was hidden.
  await node!.evaluate(element => { (element as HTMLInputElement).value = "probe"; });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Sign-in failed. Check the credentials and try again.")).toBeVisible();
  expect(signIns()).toEqual([""]);

  // The restored form still signs in with the same node, and the error's render did not replace it.
  expect(await isTheField(node)).toBe(true);
  await password.fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(workspace(page)).toBeVisible();
  expect(signIns()).toEqual(["", "fixture-password"]);
  expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([false, ""]);
  expect(fixture.requests.filter(request => JSON.stringify(request.body).includes(secret))).toHaveLength(0);
  expect(await pageText(page)).not.toContain(secret);
  expect(fixture.errors).toEqual([]);
});

test("a typed sign-in password left behind by a passkey sign-in is emptied in its detached node", async ({ page }) => {
  await mockWebAuthn(page);
  const fixture = await mountAccount(page, { passkey: true });
  const password = page.getByLabel("Password", { exact: true });
  const secret = "typed-then-passkey";
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await password.fill(secret);
  const node = await password.elementHandle();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(workspace(page)).toBeVisible();
  // The form left with the password typed and never sent: React detached the node, and the detach emptied it.
  expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([false, ""]);
  expect(fixture.requests.filter(request => JSON.stringify(request.body).includes(secret))).toHaveLength(0);
  expect(await pageText(page)).not.toContain(secret);
  expect(fixture.errors).toEqual([]);
});

test("signs in with a passkey through the platform credential API", async ({ page }) => {
  await mockWebAuthn(page);
  await mountAccount(page, { passkey: true });
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(workspace(page)).toBeVisible();
});

test("resumes a live session after a reload and drops to sign-in when it is gone", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(workspace(page)).toBeVisible();

  const sessionProbes = fixture.requests.filter(request => request.path === "/api/auth/get-session").length;
  const [resumed] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/auth/get-session") && response.status() === 200),
    page.reload(),
  ]);
  expect(await resumed.json()).toMatchObject({ authenticated: true, principal: { id: "acct-1", kind: "human" } });
  await expect(workspace(page)).toBeVisible();
  expect(fixture.requests.filter(request => request.path === "/api/auth/get-session")).toHaveLength(sessionProbes + 1);
  expect(fixture.requests.some(request => request.path === "/api/auth/sign-in/email")).toBe(false);
  await expectOnlyTabBinding(page, fixture);

  await expireSessionOnRefresh(page, fixture);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(workspace(page)).toHaveCount(0);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  expect(fixture.errors).toEqual([]);
});

/** Keep background reads from ending the session before the user can refresh. */
async function expireSessionOnRefresh(page: Page, fixture: AccountFixture): Promise<void> {
  const lists = () => fixture.requests.filter(request => request.path === LIST_READ).length;
  const before = lists();
  // Hold every project read while the session is live, the manual refresh's included.
  for (const path of [LIST_READ, STATUS_READ, WORKTREES_READ]) fixture.holds.add(path);
  try {
    await refreshList(page);
    await expect.poll(lists).toBeGreaterThan(before);
    await expect(workspace(page)).toBeVisible();
    // Whatever else the refresh asked for was answered meanwhile.
    await settle();

    // The session ends server-side; the refresh's list read is the one answered 401.
    fixture.session = null;
    const [expired] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === LIST_READ && response.status() === 401, { timeout: 10_000 }),
      fixture.releaseHeld(LIST_READ, unauthenticatedRead),
    ]);
    expect(await expired.json()).toEqual(unauthenticatedRead.json);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(workspace(page)).toHaveCount(0);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
}

test("sign-out ends the session and leaves no stale project data", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(workspace(page)).toBeVisible();

  await signOut(page);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(workspace(page)).toHaveCount(0);
  expect(fixture.session).toBeNull();
  expect(fixture.requests.some(request => request.path === "/api/auth/sign-out")).toBe(true);
});

test("enrolling TOTP ends the session and returns to sign-in with a notice", async ({ page }) => {
  const clipboard = await recordClipboard(page);
  await mountAccount(page, { preAuthenticated: true, totpCode: "123456" });
  await expect(workspace(page)).toBeVisible();

  await openSecurity(page);
  await page.getByLabel("Confirm with password").fill("fixture-password");
  await page.getByRole("button", { name: "Enable TOTP" }).click();
  const uri = page.getByLabel("Authenticator app URI");
  await expect(uri).toHaveValue(/otpauth:\/\/totp\//);
  // The second step has the focus on what the app needs; it is copied only on request.
  await expect(uri).toBeFocused();
  await expect(page.locator('[aria-current="step"]').filter({ hasText: en("account.totpStep.add") })).toHaveCount(1);
  expect(await clipboard()).toEqual([]);
  await page.getByRole("button", { name: en("account.totpUriCopy"), exact: true }).click();
  await expect.poll(clipboard).toEqual([await uri.inputValue()]);
  await page.getByLabel("TOTP code").fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();

  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByText("TOTP was enabled. Sign in again.")).toBeVisible();
  await expectSignInNotice(page, "TOTP was enabled. Sign in again.", "success");
});

test("registers a passkey in two steps and returns to sign-in", async ({ page }) => {
  await mockWebAuthn(page);
  await mountAccount(page, { preAuthenticated: true, passkey: true });
  await openSecurity(page);

  await page.getByRole("button", { name: "Register a passkey" }).click();
  await expect(page.getByText("Passkey created. Confirm it to finish registration.")).toBeVisible();
  await expect(page.locator('[aria-current="step"]').filter({ hasText: en("account.passkeyStep.confirm") })).toHaveCount(1);
  await page.getByRole("button", { name: "Confirm passkey" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByText("The passkey was registered. Sign in again.")).toBeVisible();
});

test("an installation without accounts opens its own dashboard", async ({ page }) => {
  await mountAccount(page, { loginAvailable: false });
  // It asks for the installation token; no account form renders.
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
});

test("a failed mode probe shows a retriable error instead of a sign-in form", async ({ page }) => {
  const fixture = await mountAccount(page, { authStatusFails: true });
  // A probe error is not a definitive answer: neither surface renders.
  await expect(page.getByText("Could not determine the sign-in mode")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);

  fixture.authStatusFails = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
});

for (const [name, answer] of [
  ["a dropped connection", "network"],
  ["a 503", { status: 503, json: { code: "service_unavailable" } }],
  ["a 503 without a usable body", { status: 503, json: {} }],
  ["a 500 with the code of an unavailable mode", { status: 500, json: { code: "auth_mode_unavailable" } }],
  ["a 200 without a usable body", { json: {} }],
  ["a 200 with an unknown mode", { json: { mode: "kerberos", loginAvailable: false } }],
  ["a 200 claiming a token mode with a login surface", { json: { mode: "token", loginAvailable: true } }],
  ["a 200 naming the pairing mode alone", { json: { mode: "legacy" } }],
] as const) {
  test(`${name} from the mode probe opens no sign-in form`, async ({ page }) => {
    await mountAccount(page, { authStatusAnswer: answer });
    // An answer that says nothing usable is told apart from a controller that does not answer.
    const answered = answer !== "network" && !("status" in answer);
    await expect(page.getByText(en(answered ? "account.modeUnrecognized" : "account.modeProbeFailed"), { exact: true })).toBeVisible();
    await expect(page.getByText(en(answered ? "account.modeProbeFailed" : "account.modeUnrecognized"), { exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  });
}

for (const locale of ["pl", "en"] as const) {
  test(`a controller in the retired pairing mode is explained, never signed in to, and opens once it is upgraded (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [storageKey("locale"), locale]);
    const t = (key: TranslationKey) => translate(locale, key);
    const secret = "ui-fixture-token";
    const answer: { json: unknown } = { json: { mode: "legacy", loginAvailable: false } };
    const fixture = await mountAccount(page, { authStatusAnswer: answer, search: `#token=${secret}` });
    const failure = page.getByRole("alert").filter({ hasText: t("account.modeRetired") });
    await expect(failure).toContainText(t("account.modeRetiredHelp"));
    await expect(page.locator("form")).toHaveCount(0);
    expect(await accessibilityFaults(page.locator("main"))).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The pairing link is not used either: its secret is gone, and the page asked for the mode alone.
    expect((await secretPlacement(page, secret)).holders).toEqual([]);
    expect([...new Set(fixture.requests.map(request => request.path))]).toEqual(["/api/auth/status"]);

    // Asking again changes nothing while the controller answers the same.
    await failure.getByRole("button", { name: t("account.retry"), exact: true }).click();
    await expect(failure).toBeVisible();
    // The operator stops the controller for the upgrade: that is another state, which the page finds by itself.
    fixture.authStatusFails = true;
    await expect(page.getByText(t("account.modeProbeFailed"), { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(failure).toHaveCount(0);
    answer.json = { mode: "token", loginAvailable: false };
    fixture.authStatusFails = false;
    await page.getByRole("button", { name: t("account.retry"), exact: true }).click();
    await expect(page.getByRole("heading", { name: t("access.title"), exact: true })).toBeVisible();
    await expect(page.getByText(t("access.retiredLink"), { exact: true })).toBeVisible();
    expect(fixture.errors).toEqual([]);
  });
}

for (const locale of ["pl", "en"] as const) {
  test(`a controller that refuses to name its mode is told apart from one that cannot answer, and opens once it names one (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [storageKey("locale"), locale]);
    const t = (key: TranslationKey) => translate(locale, key);
    const secret = "ui-fixture-token";
    const detail = "ui-fixture-refusal-detail";
    const answer: { status: number; json: unknown } = { status: 503, json: { code: "auth_mode_unavailable", error: detail } };
    const fixture = await mountAccount(page, { authStatusAnswer: answer, search: `#token=${secret}` });
    const probes = () => fixture.requests.filter(request => request.path === "/api/auth/status").length;
    const failure = page.getByRole("alert").filter({ hasText: t("account.modeUnrecognized") });
    await expect(failure).toContainText(t("account.modeUnrecognizedHelp"));
    await expect(page.getByText(t("account.modeProbeFailed"), { exact: true })).toHaveCount(0);
    // No surface of any mode opens in its place.
    await expect(page.locator("form")).toHaveCount(0);
    await expect(mainNavigation(page, locale)).toHaveCount(0);
    expect(await accessibilityFaults(page.locator("main"))).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // Neither the secret of the link nor the text of the refusal is shown, and the page asked for the mode alone.
    expect((await secretPlacement(page, secret)).holders).toEqual([]);
    const content = await page.content();
    expect([secret, detail].filter(text => content.includes(text))).toEqual([]);
    expect(JSON.stringify(fixture.requests)).not.toContain(secret);
    expect([...new Set(fixture.requests.map(request => request.path))]).toEqual(["/api/auth/status"]);

    // The retry asks again, and the same refusal says the same.
    const asked = probes();
    await failure.getByRole("button", { name: t("account.retry"), exact: true }).click();
    await expect.poll(probes).toBeGreaterThan(asked);
    await expect(failure).toBeVisible();
    // Another 503 is a fault of the controller, not of its mode. The page finds it by itself.
    answer.json = { code: "service_unavailable" };
    await expect(page.getByText(t("account.modeProbeFailed"), { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(failure).toHaveCount(0);
    await expect(page.locator("form")).toHaveCount(0);
    answer.status = 200;
    answer.json = { mode: "token", loginAvailable: false };
    await page.getByRole("button", { name: t("account.retry"), exact: true }).click();
    await expect(page.getByRole("heading", { name: t("access.title"), exact: true })).toBeVisible();
    expect(fixture.errors).toEqual([]);
  });
}

test("an old sign-in link opens no account session, and its notice ends with the next one", async ({ page }) => {
  const secret = "ui-fixture-token";
  const fixture = await mountAccount(page, { search: `#token=${secret}` });
  await expect(page.getByRole("heading", { name: en("account.title"), exact: true })).toBeVisible();
  await expectSignInNotice(page, en("account.retiredLink"), "neutral");
  expect((await secretPlacement(page, secret)).holders).toEqual([]);
  expect(await page.content()).not.toContain(secret);
  expect(JSON.stringify(fixture.requests)).not.toContain(secret);

  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(workspace(page)).toBeVisible();
  await signOut(page);
  await expect(page.getByRole("heading", { name: en("account.title"), exact: true })).toBeVisible();
  await expect(signInNotice(page)).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

/** The query and the fragment on screen, as written. */
const addressEnd = (page: Page) => page.evaluate(() => window.location.search + window.location.hash);
const entryNote = (page: Page) => page.evaluate(() => (window.history.state as { note?: string } | null)?.note);
/** What the page's API requests carried: address, headers and body. The document's own request never carries a fragment. */
function apiTraffic(page: Page): string[] {
  const sent: string[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/")) sent.push(JSON.stringify([request.url(), request.headers(), request.postData()])); });
  return sent;
}

test("an old sign-in link among other parts of the first address loses its secrets alone", async ({ page }) => {
  const secret = "ui-fixture-token";
  await page.addInitScript(() => window.history.replaceState({ note: "kept" }, ""));
  const sent = apiTraffic(page);
  const fixture = await mountAccount(page, { search: `?keep=a%20b#section=a%20b&token=${secret}&token=&%74oken=${secret}&token` });
  await expect(page.getByRole("heading", { name: en("account.title"), exact: true })).toBeVisible();
  await expectSignInNotice(page, en("account.retiredLink"), "neutral");
  await settle();
  expect(await addressEnd(page)).toBe("?keep=a%20b#section=a%20b&token");
  expect(await entryNote(page)).toBe("kept");
  await expect(page.getByRole("heading", { name: en("account.title"), exact: true })).toBeVisible();
  expect(await keptByBrowser(page)).not.toContain(secret);
  expect(await page.content()).not.toContain(secret);
  expect(sent.filter(request => request.includes(secret))).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("an old sign-in link among other parts loses its secrets alone in a loaded page and in its history", async ({ page }) => {
  const secret = "ui-fixture-token";
  const sent = apiTraffic(page);
  const fixture = await mountAccount(page, { search: "?keep=a%20b#token" });
  await expect(page.getByRole("heading", { name: en("account.title"), exact: true })).toBeVisible();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#token");
  await expect(signInNotice(page)).toHaveCount(0);
  // An entry with a state of its own, met again through the history. Its state carries the router's mark, so the router leaves it as written.
  await page.evaluate(value => {
    window.history.pushState({ ...window.history.state, note: "kept" }, "", `#token=${value}&section=3`);
    window.history.pushState({ ...window.history.state, note: "after" }, "", "#after");
  }, secret);
  await page.goBack();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#section=3");
  expect(await entryNote(page)).toBe("kept");
  await expectSignInNotice(page, en("account.retiredLink"), "neutral");
  await page.goForward();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#after");
  await page.goBack();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#section=3");
  // The same document: only the fragment changes, as when a link is pasted into this tab's address.
  for (const [fragment, kept] of [
    [`section=a%20b&token=${secret}`, "#section=a%20b"],
    [`token=${secret}&section=2`, "#section=2"],
    [`token&token=${secret}&&%74oken=${secret}&a=%2F&token=`, "#token&&a=%2F"],
  ] as const) {
    await page.evaluate(value => { window.location.hash = value; }, fragment);
    await expect.poll(() => addressEnd(page)).toBe(`?keep=a%20b${kept}`);
    // The router has taken the entry over; coming back to one it does not know would load the page again.
    await expect.poll(() => page.evaluate(() => Boolean(window.history.state?.__NA))).toBe(true);
  }
  await page.goBack();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#section=2");
  // What the router writes later brings no secret back.
  await settle();
  expect(await addressEnd(page)).toBe("?keep=a%20b#section=2");
  await expect(page.getByRole("heading", { name: en("account.title"), exact: true })).toBeVisible();
  expect(await keptByBrowser(page)).not.toContain(secret);
  expect(await page.content()).not.toContain(secret);
  expect(sent.filter(request => request.includes(secret))).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("an old sign-in link leaves a signed-in account where it is", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?project=web&keep=value#section=2&token=ui-fixture-token" });
  await expect(workspace(page)).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#section=2");
  expect(new URL(page.url()).searchParams.get("project")).toBe("web");
  expect(new URL(page.url()).searchParams.get("keep")).toBe("value");
  expect(fixture.errors).toEqual([]);
});

test("account mode with an unavailable provider shows a retriable notice, not a token form", async ({ page }) => {
  await mountAccount(page, { authStatusAnswer: { json: { mode: "better-auth", loginAvailable: false } } });
  await expect(page.getByText("Account sign-in is temporarily unavailable")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
});

test("a failed session probe hides account data and the sign-in form until a retry answers", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, getSessionFailures: 1 });
  await expect(page.getByText("Could not check the session")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(workspace(page)).toHaveCount(0);

  await page.getByRole("button", { name: "Try again" }).click();
  await expect(workspace(page)).toBeVisible();
  expect(fixture.requests.filter(request => request.path === "/api/auth/get-session")).toHaveLength(2);
});

test("a page opened while the installation cannot answer goes on by itself, through the mode probe and the session probe", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, authStatusFails: true, getSessionFailures: 1 });
  await expect(page.getByText("Could not determine the sign-in mode")).toBeVisible();
  await expect(page.getByText("This page tries again by itself every few seconds")).toBeVisible();
  fixture.authStatusFails = false;
  // Nothing is clicked: each probe is repeated after five seconds.
  await expect(page.getByText("Could not check the session")).toBeVisible({ timeout: 15_000 });
  await expect(workspace(page)).toBeVisible({ timeout: 15_000 });
  expect(fixture.requests.filter(request => request.path === "/api/auth/get-session")).toHaveLength(2);
});

test("sign-out retries once after a failure and then confirms", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 1 });
  await expect(workspace(page)).toBeVisible();

  await signOut(page);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  // The first attempt failed with a 503; the bounded retry confirmed the sign-out.
  expect(fixture.requests.filter(request => request.path === "/api/auth/sign-out")).toHaveLength(2);
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(fixture.errors).toEqual([]);
});

test("an unconfirmed sign-out blocks the account UI until a manual retry confirms it", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 2 });
  await expect(workspace(page)).toBeVisible();

  await signOut(page);
  // Both bounded attempts failed: the honest unconfirmed state, never a fake sign-in screen.
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(workspace(page)).toHaveCount(0);
  expect(fixture.session).not.toBeNull();
  expect(await page.evaluate(key => localStorage.getItem(key), SIGN_OUT_UNCONFIRMED_KEY)).not.toBeNull();

  fixture.signOutFailures = 0;
  await page.getByRole("button", { name: "Retry sign-out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("a reload with an unconfirmed sign-out marker finishes the sign-out instead of resuming the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 2 });
  await signOut(page);
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();

  // The session survived server-side and the marker remembers the intent: a reload
  // must complete the sign-out, never silently resume the account.
  fixture.signOutFailures = 0;
  await page.reload();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(workspace(page)).toHaveCount(0);
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("a reload whose session probe fails keeps a pending sign-out unconfirmed instead of offering sign-in", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 2 });
  await signOut(page);
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();

  fixture.getSessionFailures = 1;
  await page.reload();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(workspace(page)).toHaveCount(0);
  expect(fixture.session).not.toBeNull();

  await page.getByRole("button", { name: "Retry sign-out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("a fresh sign-in supersedes a stale sign-out marker from another tab instead of ending the new session", async ({ page }) => {
  const fixture = await mountAccount(page);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  // Another tab of the same origin recorded an unconfirmed sign-out meanwhile.
  await page.evaluate(key => localStorage.setItem(key, "1"), SIGN_OUT_UNCONFIRMED_KEY);

  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(workspace(page)).toBeVisible();
  expect(fixture.requests.filter(request => request.path === "/api/auth/sign-out")).toHaveLength(0);
  expect(fixture.session).not.toBeNull();
  expect(await page.evaluate(key => localStorage.getItem(key), SIGN_OUT_UNCONFIRMED_KEY)).toBeNull();
});

test("a reload that cannot confirm the sign-out stays on the unconfirmed screen until the user chooses", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 99 });
  await signOut(page);
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();

  await page.reload();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  await expect(workspace(page)).toHaveCount(0);

  // An explicit user choice returns to the account and clears the intent marker.
  await page.getByRole("button", { name: "Return to account" }).click();
  await expect(workspace(page)).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key), SIGN_OUT_UNCONFIRMED_KEY)).toBeNull();
  fixture.signOutFailures = 0;
});

test("losing the session mid-work returns to sign-in with a session-lost notice", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(workspace(page)).toBeVisible();

  await expireSessionOnRefresh(page, fixture);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByText("The session expired or was revoked. Sign in again.")).toBeVisible();
  // A plain session loss is information, not a confirmed success.
  await expectSignInNotice(page, "The session expired or was revoked. Sign in again.", "neutral");
});

const signOutRequests = (fixture: AccountFixture) => fixture.requests.filter(request => request.path === "/api/auth/sign-out").length;
const marker = (page: Page) => page.evaluate(key => localStorage.getItem(key), SIGN_OUT_UNCONFIRMED_KEY);

test("the sign-out intent is recorded before the request, so a reload during a stalled sign-out finishes it", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  try {
    await expect(workspace(page)).toBeVisible();
    fixture.holds.add("/api/auth/sign-out");

    await signOut(page);
    await expect(page.getByText("Signing out…")).toBeVisible();
    await expect.poll(() => signOutRequests(fixture)).toBe(1);
    // No answer exists yet, but the intent is already durable and the session is still live.
    expect(await marker(page)).toBe("1");
    expect(fixture.session).not.toBeNull();

    fixture.holds.clear();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(workspace(page)).toHaveCount(0);
    expect(fixture.session).toBeNull();
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
    await fixture.releaseHeld();
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a sign-out that never answers becomes unconfirmed in bounded time and keeps the intent", async ({ page }) => {
  await page.clock.install();
  const fixture = await mountAccount(page, { preAuthenticated: true });
  try {
    await expect(workspace(page)).toBeVisible();
    fixture.holds.add("/api/auth/sign-out");

    await signOut(page);
    await expect.poll(() => signOutRequests(fixture)).toBe(1);
    await page.clock.fastForward(SIGN_OUT_ATTEMPT_TIMEOUT_MS);
    await expect.poll(() => signOutRequests(fixture)).toBe(2);
    await expect(page.getByText("Signing out…")).toBeVisible();
    await page.clock.fastForward(SIGN_OUT_ATTEMPT_TIMEOUT_MS);
    await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
    await expect(workspace(page)).toHaveCount(0);
    expect(await marker(page)).toBe("1");
    expect(fixture.session).not.toBeNull();

    fixture.holds.clear();
    await fixture.releaseHeld();
    await page.getByRole("button", { name: "Retry sign-out" }).click();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    expect(fixture.session).toBeNull();
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a 200 sign-out without the server's sign-out proof is not a confirmation", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(workspace(page)).toBeVisible();
  fixture.signOutAnswer = { json: {} };

  await signOut(page);
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  expect(signOutRequests(fixture)).toBe(2);
  expect(fixture.session).not.toBeNull();
  expect(await marker(page)).toBe("1");

  fixture.signOutAnswer = null;
  await page.getByRole("button", { name: "Retry sign-out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(fixture.session).toBeNull();
});

const liveSessionShape = { principal: { id: "acct-1", kind: "human" }, expiresAt: "2030-01-01T00:00:00.000Z", authentication: { method: "password", factors: 1 } };
for (const [name, answer] of [
  ["an empty 200", { json: {} }],
  ["a non-JSON proxy page", { body: "<html><body>Proxy sign-in</body></html>", contentType: "text/html" }],
  ["a string authentication flag", { json: { authenticated: "false" } }],
  ["an unknown principal kind", { json: { authenticated: true, ...liveSessionShape, principal: { id: "acct-1", kind: "agent" } } }],
  ["a non-canonical expiry", { json: { authenticated: true, ...liveSessionShape, expiresAt: 1893456000000 } }],
] as Array<[string, FixtureRawAnswer]>) {
  test(`${name} from get-session is neither anonymous nor a session`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, getSessionAnswer: answer });
    await expect(page.getByText("Could not check the session")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(workspace(page)).toHaveCount(0);

    fixture.getSessionAnswer = null;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(workspace(page)).toBeVisible();
  });
}

test("a malformed get-session answer keeps a pending sign-out unconfirmed and its marker", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 2 });
  await signOut(page);
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();

  fixture.getSessionAnswer = { json: {} };
  await page.reload();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(workspace(page)).toHaveCount(0);
  // No proof arrived, so the intent survives.
  expect(await marker(page)).toBe("1");

  fixture.getSessionAnswer = null;
  await page.getByRole("button", { name: "Retry sign-out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("a late 401 from the previous session's view cannot end the next session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  try {
    await expect(workspace(page)).toBeVisible();
    const reads = () => fixture.requests.filter(request => request.path === LIST_READ).length;
    const before = reads();

    // Hold a manual refresh's list read across a whole session change.
    fixture.holds.add(LIST_READ);
    await refreshList(page);
    await expect.poll(reads).toBeGreaterThan(before);
    await signOut(page);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    fixture.holds.delete(LIST_READ);

    await page.getByLabel("Email address").fill("user@example.com");
    await page.getByLabel("Password", { exact: true }).fill("fixture-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(workspace(page)).toBeVisible();

    // The previous view aborted its read when it unmounted; whether or not the
    // browser still takes the late 401, it reaches nothing of the new session.
    await fixture.releaseHeld(LIST_READ, unauthenticatedRead);
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
    await expect(workspace(page)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(page.getByText("The session expired or was revoked. Sign in again.")).toHaveCount(0);
    expect(fixture.session).not.toBeNull();
    expect(fixture.errors).toEqual([]);
  } finally {
    // Never leave a held request behind a failure; it would stall context teardown.
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

// ---------------------------------------------------------------------------
// Account administration (D3-1a): the Accounts view of an account and of the
// installation share one typed client.
// ---------------------------------------------------------------------------

const rows = (page: Page) => page.locator("[data-account-row]");
const row = (page: Page, id: string) => page.locator(`[data-account-row="${id}"]`);
const detailHeading = (page: Page, id: string) => page.getByRole("heading", { name: en("accountAdmin.detailHeading", { id }), exact: true });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function openAccounts(page: Page) {
  await openView(page, "accountAdmin.title");
  await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
}

async function openDisable(page: Page, id: string) {
  await row(page, id).click();
  await expect(detailHeading(page, id)).toBeFocused();
  await page.getByRole("button", { name: en("accountAdmin.disable.open"), exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.locator("[data-disable-target]")).toHaveText(id);
  return dialog;
}

/**
 * The shared Alert always carries role="alert", so the self-disable dialog
 * holds two: the static warning about one's own account and the answer to an
 * attempt. Each is located on its own; a dialog without the warning holds only
 * the attempt alert.
 */
const selfWarning = (dialog: Locator) => dialog.getByRole("alert").filter({ hasText: en("accountAdmin.disable.self") });
const attemptAlert = (dialog: Locator) => dialog.getByRole("alert").filter({ hasNotText: en("accountAdmin.disable.self") });

test("Accounts view: paged list, explicit detail with roles and token metadata, refresh in place and Back focus", async ({ page }) => {
  const fixture = await mountAccount(page, administrator);
  await expect(workspace(page)).toBeVisible();
  await openAccounts(page);
  await expect(page).toHaveURL(/\?view=accounts$/);
  await expect(rows(page)).toHaveCount(20);
  await expect(row(page, SELF_ID)).toContainText(en("accountAdmin.kind.human"));
  await expect(row(page, "agent-old")).toContainText(en("accountAdmin.status.disabled"));
  await expect(row(page, "agent-ci")).toContainText(en("accountAdmin.rowTokens", { count: 7 }));
  // Nothing beyond the first page is read before an explicit selection; the cookie is the only credential.
  expect(fixture.accountOperations.calls.map(call => [call.operation, call.body])).toEqual([["account.list", {}]]);

  await page.getByRole("button", { name: en("accountAdmin.nextPage"), exact: true }).click();
  await expect(rows(page)).toHaveCount(3);
  await expect(row(page, "user-19")).toBeVisible();
  expect(fixture.accountOperations.calls.at(-1)!.body).toEqual({ cursor: "user-16" });
  await expect(page.getByRole("button", { name: en("accountAdmin.nextPage"), exact: true })).toBeDisabled();
  await page.getByRole("button", { name: en("accountAdmin.previousPage"), exact: true }).click();
  await expect(rows(page)).toHaveCount(20);
  expect(fixture.accountOperations.calls.at(-1)!.body).toEqual({});

  await row(page, "agent-ci").click();
  await expect(detailHeading(page, "agent-ci")).toBeFocused();
  await expect(row(page, "agent-ci")).toHaveAttribute("aria-current", "true");
  const detail = page.locator('[data-account-detail="agent-ci"]');
  await expect(detail).toContainText(LONG_LABEL);
  await expect(detail.locator("[data-account-tokens] li")).toHaveCount(8);
  await expect(detail).toContainText(en("accountAdmin.tokens.truncated", { limit: 8 }));
  await expect(detail).toContainText(en("accountAdmin.token.status.revoked"));
  await expect(detail.locator("[data-account-project-roles]")).toContainText(en("accountRoles.role.operator"));
  await expect(detail.locator("[data-account-project-roles]")).toContainText(en("accountRoles.role.executor"));
  await expect(detail).toContainText(en("accountAdmin.enrollment.agent"));
  expect(fixture.accountOperations.calls.at(-1)).toMatchObject({ operation: "account.get", body: { accountId: "agent-ci" } });

  // A server-side change appears after an explicit refresh, without losing the open detail or the page.
  const current = fixture.accountOperations.accounts.get("agent-ci")!;
  fixture.accountOperations.accounts.set("agent-ci", { ...current, status: "disabled" });
  await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expect(detail).toContainText(en("accountAdmin.detail.retained"));
  await expect(row(page, "agent-ci")).toContainText(en("accountAdmin.status.disabled"));
  await expect(rows(page)).toHaveCount(20);

  // Small screens show the list or the detail; long token labels wrap inside the detail.
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator("[data-account-list]")).toBeHidden();
  expect(await detail.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.getByRole("button", { name: en("accountAdmin.back"), exact: true }).click();
  await expect(row(page, "agent-ci")).toBeFocused();
  await expect(detail).toHaveCount(0);

  for (const call of fixture.accountOperations.calls) {
    expect(call).toMatchObject({ authorization: null, productToken: null, key: null });
  }
  // Polish labels, in the sidebar as well.
  await page.setViewportSize({ width: 1280, height: 800 });
  await selectLanguage(page);
  await expect(mainNavigation(page, "pl").getByRole("button", { name: translate("pl", "accountAdmin.title"), exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: translate("pl", "accountAdmin.listHeading") })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

test("Accounts view: the search and filters narrow the loaded page, a full ID opens an account from another page, and IDs are copied on request", async ({ page }) => {
  const clipboard = await recordClipboard(page);
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  const search = page.getByRole("searchbox", { name: en("accountAdmin.search"), exact: true });
  await expect(search).toHaveAttribute("data-view-search");
  const choose = async (filter: TranslationKey, option: TranslationKey) => {
    await page.getByRole("combobox", { name: en(filter), exact: true }).click();
    await page.getByRole("option", { name: en(option), exact: true }).click();
  };

  // A part of an ID, whatever its case, or a token finds the account.
  await search.fill("HUMAN");
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "human-reader")).toBeVisible();
  await search.fill(tokenIdOf(9));
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "agent-old")).toBeVisible();
  await search.fill("");
  await choose("accountAdmin.detail.kind", "accountAdmin.kind.agent");
  await expect(rows(page)).toHaveCount(2);
  await choose("accountAdmin.detail.status", "accountAdmin.status.disabled");
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "agent-old")).toBeVisible();

  // An account of another page is not found here; its full ID opens it. Nothing was read for the search itself.
  await search.fill("user-19");
  await expect(page.getByText(en("accountAdmin.noMatchPage"), { exact: true })).toBeVisible();
  expect(ops.calls.map(call => call.operation)).toEqual(["account.list"]);
  await page.getByRole("button", { name: en("accountAdmin.openExact"), exact: true }).click();
  await expect(detailHeading(page, "user-19")).toBeFocused();
  expect(ops.calls.map(call => [call.operation, call.body])).toEqual([["account.list", {}], ["account.get", { accountId: "user-19" }]]);
  await page.getByRole("button", { name: en("accountAdmin.clearFilters"), exact: true }).click();
  await expect(rows(page)).toHaveCount(20);
  await expect(search).toBeFocused();

  // The account ID and a token ID are copied whole, each only on request.
  expect(await clipboard()).toEqual([]);
  await page.getByRole("button", { name: en("accountAdmin.copyId"), exact: true }).click();
  await expect.poll(clipboard).toEqual(["user-19"]);
  await openAgent(page, "agent-ci");
  await page.getByRole("button", { name: en("accountAdmin.token.copyId", { id: tokenIdOf(2) }), exact: true }).click();
  await expect.poll(clipboard).toEqual(["user-19", tokenIdOf(2)]);
  expect(fixture.errors).toEqual([]);
});

test("Accounts view: a token whose expiry passed is not shown or counted as working, and can still be revoked", async ({ page }) => {
  const ops = accountOperationsFixture();
  const agent = ops.accounts.get("agent-ci")!;
  const [first, second] = agent.tokens;
  ops.accounts.set("agent-ci", {
    ...agent, tokensTruncated: false,
    tokens: [{ ...first!, createdAt: "2019-01-01T00:00:00.000Z", expiresAt: "2020-01-01T00:00:00.000Z" }, second!],
  });
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: "?view=accounts" });
  await expect(row(page, "agent-ci")).toContainText(en("accountAdmin.rowTokens", { count: 1 }));
  await openAgent(page, "agent-ci");
  const tokens = page.locator('[data-account-detail="agent-ci"] [data-account-tokens] li');
  await expect(tokens).toHaveCount(2);
  await expect(tokens.first().getByText(en("accountAdmin.token.status.expired"), { exact: true })).toBeVisible();
  await expect(tokens.first().getByText(en("accountAdmin.token.status.active"), { exact: true })).toHaveCount(0);
  await expect(tokens.nth(1).getByText(en("accountAdmin.token.status.active"), { exact: true })).toBeVisible();
  await expect(page.locator(`[data-token-revoke="${first!.tokenId}"]`)).toBeEnabled();
  expect(fixture.errors).toEqual([]);
});

test("create: no issuance, one stable intent key across an explicit retry of an unknown outcome, a new key per intent", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  // The first create commits, but its answer is lost in transit.
  ops.dropAnswers.add("account.create");
  const trigger = page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(en("accountAdmin.create.description"));
  await expect(dialog.getByRole("radio", { name: new RegExp(`^${en("accountAdmin.kind.human")}`) })).toBeChecked();
  await dialog.getByRole("radio", { name: new RegExp(`^${en("accountAdmin.kind.agent")}`) }).check();
  await dialog.getByRole("button", { name: en("accountAdmin.create.submit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  expect(ops.created).toBe(1);
  // No automatic retry: one request so far.
  expect(ops.calls.filter(call => call.operation === "account.create")).toHaveLength(1);
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(page.locator('[role="status"]').filter({ hasText: en("accountAdmin.create.done", { id: "new-agent-1" }) })).toBeVisible();
  const creates = ops.calls.filter(call => call.operation === "account.create");
  expect(creates).toHaveLength(2);
  expect(creates[0]!.key).toMatch(UUID);
  expect(creates[1]!.key).toBe(creates[0]!.key);
  expect(creates.map(call => call.body)).toEqual([{ kind: "agent" }, { kind: "agent" }]);
  // The retry replayed the retained result: one account, empty.
  expect(ops.created).toBe(1);
  const detail = page.locator('[data-account-detail="new-agent-1"]');
  await expect(detail).toContainText(en("accountAdmin.tokens.none"));
  await expect(detail.getByText(en("accountAdmin.detail.none"), { exact: true })).toHaveCount(2);

  // A new intent (a new dialog) gets a new key; Escape closes and restores focus.
  await trigger.click();
  await dialog.getByRole("button", { name: en("accountAdmin.create.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const keys = ops.calls.filter(call => call.operation === "account.create").map(call => call.key);
  expect(new Set(keys).size).toBe(2);
  expect(ops.calls.filter(call => call.operation === "account.create").at(-1)).toMatchObject({ body: { kind: "human" } });
  expect(ops.created).toBe(2);
  await trigger.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  for (const call of ops.calls) expect(call).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.errors).toEqual([]);
});

test("disable: exact-ID confirmation, last-admin and stale-login refusals keep the account, success reports its effects", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);

  // The signed-in sole administrator: the self warning, then the last-admin refusal.
  let dialog = await openDisable(page, SELF_ID);
  await expect(selfWarning(dialog)).toHaveCount(1);
  await expect(selfWarning(dialog)).toHaveText(en("accountAdmin.disable.self"));
  await expect(attemptAlert(dialog)).toHaveCount(0);
  const confirm = dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("acct-");
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill(SELF_ID);
  await confirm.click();
  await expect(attemptAlert(dialog)).toContainText(en("accountAdmin.error.lastAdmin"));
  // The refusal is reported next to the warning, which stays.
  await expect(dialog.getByRole("alert")).toHaveCount(2);
  await expect(selfWarning(dialog)).toHaveCount(1);
  await expect(dialog).toBeVisible();
  expect(ops.accounts.get(SELF_ID)!.status).toBe("active");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: en("accountAdmin.disable.open"), exact: true })).toBeFocused();

  // A login older than ten minutes: guidance to sign in again, no permission refusal and no change.
  ops.loginStale = true;
  dialog = await openDisable(page, "human-reader");
  await expect(selfWarning(dialog)).toHaveCount(0);
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("human-reader");
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(attemptAlert(dialog)).toContainText(en("accountAdmin.error.loginStale"));
  await expect(dialog.getByRole("alert")).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.reauthenticate") })).toBeVisible();
  expect(ops.accounts.get("human-reader")!.status).toBe("active");
  await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(rows(page)).toHaveCount(20);

  ops.loginStale = false;
  dialog = await openDisable(page, "agent-ci");
  await expect(dialog).not.toContainText(en("accountAdmin.disable.self"));
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("agent-ci");
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[role="status"]').filter({ hasText: en("accountAdmin.disable.done", { id: "agent-ci", tokens: 7, sessions: 2 }) })).toBeVisible();
  await expect(page.locator('[data-account-detail="agent-ci"]')).toContainText(en("accountAdmin.detail.retained"));
  // The trigger is gone with the active status; focus stays on the detail heading.
  await expect(page.getByRole("button", { name: en("accountAdmin.disable.open"), exact: true })).toHaveCount(0);
  await expect(detailHeading(page, "agent-ci")).toBeFocused();
  const disables = ops.calls.filter(call => call.operation === "account.disable");
  expect(disables.map(call => call.body)).toEqual([{ accountId: SELF_ID }, { accountId: "human-reader" }, { accountId: "agent-ci" }]);
  expect(new Set(disables.map(call => call.key)).size).toBe(3);
  for (const call of disables) expect(call.key).toMatch(UUID);
  expect(fixture.errors).toEqual([]);
});

test("self-disable that commits and then loses the session ends it with an explicit notice", async ({ page }) => {
  const ops = accountOperationsFixture();
  const user = ops.accounts.get("user-01")!;
  ops.accounts.set("user-01", { ...user, roles: { installation: ["admin"], projects: [] } });
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts", accountOperations: ops });
  await expect(rows(page)).toHaveCount(20);
  // The release check refuses the answer after the commit: the session was reclaimed by the disable itself.
  ops.override = call => {
    if (call.operation !== "account.disable") return null;
    ops.accounts.set(SELF_ID, { ...ops.accounts.get(SELF_ID)!, status: "disabled" });
    fixture.session = null;
    return publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "committed");
  };
  const dialog = await openDisable(page, SELF_ID);
  await expect(dialog).toContainText(en("accountAdmin.disable.self"));
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByText(en("accountAdmin.selfDisabled"))).toBeVisible();
  await expect(page.locator("[data-account-row]")).toHaveCount(0);
  expect(ops.calls.filter(call => call.operation === "account.disable")).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

const LIST_PATH = "/api/operations/account.list";
const notice = (page: Page) => page.locator("[data-account-notice]");
const forbidden = () => publicError("forbidden", 403, "permission_denied", "none", null);

for (const [name, answer, expected, locale] of [
  ["a released 200 (control)", null, "accountAdmin.selfDisabled", "en"],
  ["a 401 whose effect is committed", publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "committed"), "accountAdmin.selfDisabled", "en"],
  // Not an error the controller can release (an unknown effect is only `outcome_unknown`): nothing in it is believed, and
  // the 401 alone leaves the outcome unknown.
  ["a non-contract 401 claiming an unknown effect", publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "unknown"), "accountAdmin.selfDisableUncertain", "en"],
  ["a malformed 401", { status: 401, json: "<html>proxy</html>" }, "accountAdmin.selfDisableUncertain", "pl"],
] as const) {
  test(`self-disable answered by ${name} signs out and claims success only when it is proven`, async ({ page }) => {
    const ops = accountOperationsFixture();
    const user = ops.accounts.get("user-01")!;
    ops.accounts.set("user-01", { ...user, roles: { installation: ["admin"], projects: [] } });
    const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts", accountOperations: ops });
    const tr = (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values);
    await expect(rows(page)).toHaveCount(20);
    if (answer) {
      ops.override = call => {
        if (call.operation !== "account.disable") return null;
        // The disable may have ended this session before its answer was released.
        fixture.session = null;
        return answer;
      };
    }
    if (locale === "pl") await selectLanguage(page);
    await row(page, SELF_ID).click();
    await expect(page.getByRole("heading", { name: tr("accountAdmin.detailHeading", { id: SELF_ID }), exact: true })).toBeFocused();
    await page.getByRole("button", { name: tr("accountAdmin.disable.open"), exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(tr("accountAdmin.disable.self"));
    await dialog.getByLabel(tr("accountAdmin.disable.confirmLabel")).fill(SELF_ID);
    await dialog.getByRole("button", { name: tr("accountAdmin.disable.submit"), exact: true }).click();
    await expect(page.getByRole("heading", { name: tr("account.title") })).toBeVisible();
    await expect(page.getByText(tr(expected))).toBeVisible();
    // Only the proven disable is presented as a success; the unknown outcome is a caution in both languages.
    await expectSignInNotice(page, tr(expected), expected === "accountAdmin.selfDisabled" ? "success" : "caution");
    if (expected !== "accountAdmin.selfDisabled") await expect(page.getByText(tr("accountAdmin.selfDisabled"))).toHaveCount(0);
    await expect(rows(page)).toHaveCount(0);
    expect(ops.calls.filter(call => call.operation === "account.disable")).toHaveLength(1);
    expect(fixture.errors).toEqual([]);
  });
}

test("a self-disable answer about another account claims nothing; the next answer ends the session without claiming success", async ({ page }) => {
  const ops = accountOperationsFixture();
  const user = ops.accounts.get("user-01")!;
  ops.accounts.set("user-01", { ...user, roles: { installation: ["admin"], projects: [] } });
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts", accountOperations: ops });
  await expect(rows(page)).toHaveCount(20);
  // The disable commits (the fixture ends the session), but the released answer names another account.
  ops.override = call => (call.operation === "account.disable"
    ? { status: 200, json: { account: { accountId: "user-01", kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 1, sessionsRemaining: false } }
    : null);
  const dialog = await openDisable(page, SELF_ID);
  await expect(selfWarning(dialog)).toHaveCount(1);
  await expect(attemptAlert(dialog)).toHaveCount(0);
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(attemptAlert(dialog)).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(selfWarning(dialog)).toHaveCount(1);
  expect(fixture.session).toBeNull();
  await expect(page.getByText(en("accountAdmin.selfDisabled"))).toHaveCount(0);
  // The explicit retry of the same intent meets the ended session: sign-in with the plain session notice.
  ops.override = null;
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
  await expect(page.getByText(en("account.sessionLost"))).toBeVisible();
  await expectSignInNotice(page, en("account.sessionLost"), "neutral");
  await expect(page.getByText(en("accountAdmin.selfDisabled"))).toHaveCount(0);
  const disables = ops.calls.filter(call => call.operation === "account.disable");
  expect(disables).toHaveLength(2);
  expect(disables[1]!.key).toBe(disables[0]!.key);
  expect(fixture.errors).toEqual([]);
});

test("mismatched and malformed mutation answers stay unknown; an explicit retry reuses the key and a cleanup uses a fresh one", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);

  // Create: an agent was chosen, the answer describes a human.
  ops.override = call => (call.operation === "account.create"
    ? { status: 200, json: { account: { accountId: "new-human-9", kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false } } }
    : null);
  const trigger = page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true });
  await trigger.click();
  const createDialog = page.getByRole("dialog");
  await createDialog.getByRole("radio", { name: new RegExp(`^${en("accountAdmin.kind.agent")}`) }).check();
  await createDialog.getByRole("button", { name: en("accountAdmin.create.submit"), exact: true }).click();
  await expect(createDialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(page.getByText("new-human-9")).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  ops.override = null;
  await createDialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(createDialog).toHaveCount(0);
  await expect(notice(page)).toContainText(en("accountAdmin.create.done", { id: "new-agent-1" }));
  const creates = ops.calls.filter(call => call.operation === "account.create");
  expect(creates.map(call => call.body)).toEqual([{ kind: "agent" }, { kind: "agent" }]);
  expect(creates[1]!.key).toBe(creates[0]!.key);

  // Disable: an answer about another account, then a failure without the released envelope.
  let dialog = await openDisable(page, "human-reader");
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("human-reader");
  ops.override = call => (call.operation === "account.disable"
    ? { status: 200, json: { account: { accountId: "user-01", kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 0, sessionsRemaining: false } }
    : null);
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  ops.override = call => (call.operation === "account.disable" ? { status: 500, json: { error: "proxy failure" } } : null);
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect.poll(() => ops.calls.filter(call => call.operation === "account.disable").length).toBe(2);
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  expect(ops.accounts.get("human-reader")!.status).toBe("active");
  expect(ops.accounts.get("user-01")!.status).toBe("active");

  // The third attempt commits but leaves provider sessions behind.
  ops.override = call => {
    if (call.operation !== "account.disable") return null;
    ops.override = null;
    ops.accounts.set("human-reader", { ...ops.accounts.get("human-reader")!, status: "disabled" });
    return { status: 200, json: { account: { accountId: "human-reader", kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 1, sessionsRemaining: true } };
  };
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toContainText(en("accountAdmin.disable.done", { id: "human-reader", tokens: 0, sessions: 1 }));
  await expect(notice(page)).toContainText(en("accountAdmin.disable.remaining"));
  await expect(page.locator('[data-account-detail="human-reader"]')).toContainText(en("accountAdmin.detail.retained"));

  // The cleanup is a new intent: a new dialog, the exact ID again and a fresh key.
  const cleanup = page.getByRole("button", { name: en("accountAdmin.disable.continue"), exact: true });
  await cleanup.focus();
  await page.keyboard.press("Enter");
  dialog = page.getByRole("alertdialog");
  await expect(dialog.locator("[data-disable-target]")).toHaveText("human-reader");
  await expect(dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true })).toBeDisabled();
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("human-reader");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toContainText(en("accountAdmin.disable.unchanged", { id: "human-reader", tokens: 0, sessions: 0 }));
  await expect(cleanup).toHaveCount(0);
  const disables = ops.calls.filter(call => call.operation === "account.disable");
  expect(disables.map(call => call.body)).toEqual(Array.from({ length: 4 }, () => ({ accountId: "human-reader" })));
  expect(new Set(disables.slice(0, 3).map(call => call.key)).size).toBe(1);
  expect(disables[3]!.key).toMatch(UUID);
  expect(disables[3]!.key).not.toBe(disables[0]!.key);
  expect(fixture.errors).toEqual([]);
});

test("a late refresh refusal clears an ID-bearing success notice, and re-admission shows no stale ID", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  try {
    await expect(rows(page)).toHaveCount(20);
    const dialog = await openDisable(page, "agent-ci");
    await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("agent-ci");
    await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
    await expect(notice(page)).toContainText(en("accountAdmin.disable.done", { id: "agent-ci", tokens: 7, sessions: 2 }));
    await expect(page.locator('[data-account-detail="agent-ci"]')).toContainText(en("accountAdmin.detail.retained"));
    // The re-read after the disable has answered too, so the next held list is the refresh's own.
    await expect(row(page, "agent-ci")).toContainText(en("accountAdmin.status.disabled"));

    // A refresh whose list answer arrives only after the authority was withdrawn.
    const lists = () => fixture.requests.filter(request => request.path === LIST_PATH).length;
    const before = lists();
    fixture.holds.add(LIST_PATH);
    await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    await expect.poll(lists).toBe(before + 1);
    await expect(notice(page)).toBeVisible();
    fixture.holds.delete(LIST_PATH);
    await fixture.releaseHeld(LIST_PATH, forbidden());
    await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    await expect(page.getByText("agent-ci")).toHaveCount(0);
    await expect(page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true })).toBeDisabled();

    // Re-admission: the rows return, the earlier notice and detail do not.
    await page.locator('[data-account-refusal="denied"]').getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.locator("[data-account-detail]")).toHaveCount(0);
    await expect(page.locator('[role="status"]').filter({ hasText: "agent-ci" })).toHaveCount(0);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a concurrent refusal closes the create dialog and cancels its pending create; its late answer is discarded even after a reload", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  try {
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(rows(page)).toHaveCount(20);
    const lists = () => fixture.requests.filter(request => request.path === LIST_PATH).length;
    const before = lists();
    fixture.holds.add(LIST_PATH);
    await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    await expect.poll(lists).toBe(before + 1);

    // While that read is pending, a create is sent and held by the server.
    const trigger = page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("radio", { name: new RegExp(`^${en("accountAdmin.kind.agent")}`) }).check();
    ops.override = call => (call.operation === "account.create" ? "hold" : null);
    await dialog.getByRole("button", { name: en("accountAdmin.create.submit"), exact: true }).click();
    await expect.poll(() => ops.calls.filter(call => call.operation === "account.create").length).toBe(1);

    // The earlier read answers with a refusal: the dialog closes and nothing privileged stays offered.
    fixture.holds.delete(LIST_PATH);
    await fixture.releaseHeld(LIST_PATH, forbidden());
    await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeDisabled();

    // Restart after the refusal, then a new dialog; the create sent before the refusal answers late.
    ops.override = null;
    await page.locator('[data-account-refusal="denied"]').getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await trigger.click();
    await expect(dialog).toBeVisible();
    await fixture.releaseHeld("/api/operations/account.create", {
      status: 200, json: { account: { accountId: "late-agent", kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false } },
    });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
    await expect(dialog).toBeVisible();
    await expect(page.getByText("late-agent")).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.locator("[data-account-detail]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    // Nothing was retried automatically.
    expect(ops.calls.filter(call => call.operation === "account.create")).toHaveLength(1);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a refusal clears the rows and leaves other views usable; late answers are discarded; a 401 ends the session", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await row(page, "agent-ci").click();
  await expect(page.locator('[data-account-detail="agent-ci"]')).toContainText(LONG_LABEL);
  const GET_PATH = "/api/operations/account.get";
  /** Requests for a path recorded since a mark; a mark taken with a hold in place covers only held requests. */
  const since = (mark: number, path: string) => fixture.requests.slice(mark).filter(request => request.path === path).map(request => request.body);

  // Permission lost: rows and the open detail are cleared, nothing privileged stays offered.
  // The refresh reads the list and the open detail; both are held until each has
  // reached the server, so neither request can still arrive after this step.
  ops.mode = "denied";
  for (const path of [LIST_PATH, GET_PATH]) fixture.holds.add(path);
  let mark = fixture.requests.length;
  await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expect.poll(() => since(mark, LIST_PATH)).toEqual([{}]);
  await expect.poll(() => since(mark, GET_PATH)).toEqual([{ accountId: "agent-ci" }]);
  for (const path of [LIST_PATH, GET_PATH]) fixture.holds.delete(path);
  await fixture.releaseHeld(LIST_PATH, forbidden());
  await expect(page.locator('[data-account-refusal="denied"]')).toContainText(en("accountAdmin.refusal.denied"));
  // The detail read answered after the refusal is discarded: no detail comes back.
  await fixture.releaseHeld(GET_PATH, { status: 200, json: { account: { ...ops.accounts.get("agent-ci"), adminRevision: "0" } } });
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator("[data-account-detail]")).toHaveCount(0);
  await expect(page.getByText(LONG_LABEL)).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true })).toBeDisabled();
  await expect(page.getByText(en("accountAdmin.create.unavailable"))).toBeVisible();
  await openView(page, "dashboard.navWorktrees");
  await expect(workspace(page)).toBeVisible();

  // Permission regained: a fresh visit re-proves it.
  ops.mode = "allowed";
  await openAccounts(page);
  await expect(rows(page)).toHaveCount(20);
  await expect(page.locator("[data-account-detail]")).toHaveCount(0);

  // Choosing another account cancels the pending detail; its late answer never renders.
  fixture.holds.add(GET_PATH);
  mark = fixture.requests.length;
  await row(page, "agent-ci").click();
  // Exactly this selection's read is held before the switch.
  await expect.poll(() => since(mark, GET_PATH)).toEqual([{ accountId: "agent-ci" }]);
  await expect(page.getByText(LONG_LABEL)).toHaveCount(0);
  fixture.holds.delete(GET_PATH);
  await row(page, "human-reader").click();
  await expect(page.locator('[data-account-detail="human-reader"]')).toContainText(en("accountAdmin.enrollment.absent"));
  expect(since(mark, GET_PATH)).toEqual([{ accountId: "agent-ci" }, { accountId: "human-reader" }]);
  await fixture.releaseHeld(GET_PATH, { status: 200, json: { account: { ...ops.accounts.get("agent-ci"), adminRevision: "0" } } });
  await expect(page.locator('[data-account-detail="agent-ci"]')).toHaveCount(0);
  await expect(page.getByText(LONG_LABEL)).toHaveCount(0);

  // Leaving the view cancels a pending list read; returning starts a fresh one.
  fixture.holds.add(LIST_PATH);
  mark = fixture.requests.length;
  await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expect.poll(() => since(mark, LIST_PATH)).toEqual([{}]);
  await openView(page, "dashboard.navWorktrees");
  fixture.holds.delete(LIST_PATH);
  await fixture.releaseHeld(LIST_PATH, { status: 200, json: { items: [], nextCursor: null } });
  await expect(workspace(page)).toBeVisible();

  // The session ends server-side: the next account read returns to sign-in with the session notice.
  // The session stays live, so no background read can end it first; the
  // Accounts visit's own list read is held and is the only request answered 401.
  const unauthenticated = publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null);
  fixture.holds.add(LIST_PATH);
  try {
    mark = fixture.requests.length;
    const [listRequest] = await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname === LIST_PATH),
      openView(page, "accountAdmin.title"),
    ]);
    // Exactly this visit's read is held, and the account view is still signed in.
    await expect.poll(() => since(mark, LIST_PATH)).toEqual([{}]);
    expect(fixture.requests.slice(mark).filter(request => request.path === LIST_PATH).map(request => [request.method, request.authorization])).toEqual([["POST", null]]);
    await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
    await expect(page.getByText(en("accountAdmin.create.pending"))).toBeVisible();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(page.getByText(en("account.sessionLost"))).toHaveCount(0);

    // Only now does the server refuse that held read; the observed answer is its own.
    const [refused] = await Promise.all([
      page.waitForResponse(response => response.request() === listRequest),
      fixture.releaseHeld(LIST_PATH, unauthenticated),
    ]);
    expect(refused.status()).toBe(401);
    expect(await refused.json()).toEqual(unauthenticated.json);
    fixture.session = null;
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(page.getByText(en("account.sessionLost"))).toBeVisible();
    await expect(page.locator("[data-account-row]")).toHaveCount(0);
    expect(since(mark, LIST_PATH)).toEqual([{}]);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

/** An installation bearer in the controller's exact grammar, which every operations client requires. */
const INSTALLATION_TOKEN = `wsi_33333333-3333-4333-8333-333333333333_${"c".repeat(64)}`;
/**
 * The installation dashboard with `/api/operations/account.*` answered by the
 * fixture store. Every other operation falls back to the dashboard fixture's own
 * handler; `reads` records the credential each one carried, those of the mount included.
 */
async function mountInstallationAccounts(page: Page, options: Parameters<typeof mountDashboard>[2] = {}, { awaitShell = true } = {}) {
  const ops: AccountOperationsFixture = accountOperationsFixture();
  // Open and token modes: account administration is disabled by mode.
  ops.mode = "disabled";
  const held: Route[] = [];
  const reads: Array<{ operation: string; authorization: string | null; productToken: string | null; cookie: string | null }> = [];
  const OPERATIONS = "/api/operations/";
  const administers = (operation: string) => /^(account|role)\./.test(operation);
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    const operation = pathname.slice(OPERATIONS.length);
    if (!pathname.startsWith(OPERATIONS) || administers(operation) || isCoordinationOperation(operation)) return;
    const headers = request.headers();
    reads.push({ operation, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, cookie: headers.cookie ?? null });
  });
  const shell = await mountDashboard(page, dashboardFixture(), options);
  await page.route("**/api/operations/**", route => {
    const request = route.request();
    const headers = request.headers();
    const operation = new URL(request.url()).pathname.slice(OPERATIONS.length);
    // The tab binding and every other operation belong to the dashboard fixture's store, in the fixture's own mode.
    if (!administers(operation)) return route.fallback();
    const answer = answerAccountOperation(ops, {
      operation, body: request.postDataJSON() ?? {},
      key: headers["idempotency-key"] ?? null, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null,
      cookie: headers.cookie ?? null,
    });
    if (answer === "hold") { held.push(route); return; }
    if (answer === "abort") return route.abort("connectionreset");
    return route.fulfill({ status: answer.status, json: answer.json });
  });
  if (awaitShell) {
    await expect(page.getByRole("button", { name: en("layout.system"), exact: true })).toBeVisible();
    await expect(page.getByText(en("dashboard.connecting"))).toHaveCount(0);
  }
  return { ops, shell, held, reads };
}

/** The one Accounts view, which every kind of session opens. */
const accountsView = (page: Page) => page.locator("[data-account-administration]");

/** Accounts are not enabled: the view says what they are and what to do, and offers no control that cannot work. */
async function expectNotEnabled(page: Page, now: "accountAdmin.notEnabled.nowToken" | "accountAdmin.notEnabled.nowOpen", after: "accountAdmin.notEnabled.afterToken" | "accountAdmin.notEnabled.after") {
  const accounts = accountsView(page);
  const explained = accounts.locator("[data-accounts-not-enabled]");
  await expect(explained.getByRole("heading", { name: en("accountAdmin.notEnabled.title"), exact: true })).toBeVisible();
  for (const key of ["accountAdmin.notEnabled.what", now, "accountAdmin.notEnabled.prepare", "accountAdmin.notEnabled.choose", "accountAdmin.notEnabled.restart", after] as const) {
    await expect(explained).toContainText(en(key));
  }
  await expect(explained.getByText("worktree-control auth mode set better-auth", { exact: true })).toBeVisible();
  await expect(explained.getByRole("link", { name: en("accountAdmin.notEnabled.guide") })).toHaveAttribute("href", /\/docs\/authentication\.md#turn-on-account-mode$/);
  // The only button copies the command.
  await expect(accounts.getByRole("button")).toHaveCount(1);
  await expect(accounts.locator("[data-account-refusal]")).toHaveCount(0);
}

test("installation dashboard: the Accounts view says how to turn accounts on, with the installation bearer only", async ({ page }) => {
  const { ops, shell, reads } = await mountInstallationAccounts(page, { accessToken: INSTALLATION_TOKEN });
  await openView(page, "accountAdmin.title");
  await expectNotEnabled(page, "accountAdmin.notEnabled.nowToken", "accountAdmin.notEnabled.afterToken");
  expect(ops.calls).toHaveLength(1);
  expect(ops.calls[0]).toMatchObject({ operation: "account.list", body: {}, key: null, authorization: `Bearer ${INSTALLATION_TOKEN}`, productToken: null, cookie: null });
  // The shared reads the dashboard made went to its own fixture, with the installation bearer only, and so did its tab binding.
  await expect.poll(() => reads.map(read => read.operation)).toEqual(expect.arrayContaining(["config.read"]));
  for (const read of reads) expect(read).toMatchObject({ authorization: `Bearer ${INSTALLATION_TOKEN}`, productToken: null, cookie: null });
  expect(shell.coordination.lifecycle("coordination.open").map(call => [call.authorization, call.productToken, call.cookie, call.status])).toEqual([
    [`Bearer ${INSTALLATION_TOKEN}`, null, null, 200],
  ]);

  await selectLanguage(page);
  await expect(accountsView(page)).toContainText(translate("pl", "accountAdmin.notEnabled.title"));
  expect(shell.errors).toEqual([]);
});

test("installation dashboard: an account list that cannot be read is read again from the page", async ({ page }) => {
  const { ops, shell } = await mountInstallationAccounts(page, { accessToken: INSTALLATION_TOKEN });
  ops.override = () => publicError("unavailable", 503, "database_unavailable", "retry", null);
  await openView(page, "accountAdmin.title");
  const accounts = accountsView(page);
  await expect(accounts.getByRole("alert")).toBeVisible();
  // Whether accounts are enabled is not known yet, so the page neither says that they are not nor offers to create one.
  await expect(accounts.locator("[data-accounts-not-enabled]")).toHaveCount(0);
  await expect(accounts.getByRole("button", { name: en("accountAdmin.create.open"), exact: true })).toHaveCount(0);
  ops.override = null;
  await accounts.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expectNotEnabled(page, "accountAdmin.notEnabled.nowToken", "accountAdmin.notEnabled.afterToken");
  expect(shell.errors).toEqual([]);
});

test("installation dashboard: open mode sends no credential, not even the open-mode placeholder", async ({ page }) => {
  const open = await mountInstallationAccounts(page, { openMode: true, openWithToken: false });
  await openView(page, "accountAdmin.title");
  await expectNotEnabled(page, "accountAdmin.notEnabled.nowOpen", "accountAdmin.notEnabled.after");
  expect(open.ops.calls).toHaveLength(1);
  expect(open.ops.calls[0]).toMatchObject({ operation: "account.list", authorization: null, productToken: null, cookie: null });
  expect(JSON.stringify(open.ops.calls)).not.toContain("open-mode");
  await expect.poll(() => open.reads.map(read => read.operation)).toEqual(expect.arrayContaining(["config.read"]));
  for (const read of open.reads) expect(read).toMatchObject({ authorization: null, productToken: null, cookie: null });
  expect(JSON.stringify(open.reads)).not.toContain("open-mode");
  expect(open.shell.coordination.lifecycle("coordination.open").map(call => [call.identity, call.authorization, call.productToken, call.cookie, call.status])).toEqual([
    ["open", null, null, null, 200],
  ]);
  expect(open.shell.errors).toEqual([]);
});

test("installation dashboard: a pairing token the tab still keeps is refused, removed, and never reaches an operation", async ({ page }) => {
  const LEGACY_TOKEN = "ui-fixture-token";
  const legacy = await mountInstallationAccounts(page, { accessToken: LEGACY_TOKEN }, { awaitShell: false });
  // Not the installation bearer: the shell refuses it locally and asks for one.
  await expect(page.getByRole("heading", { name: en("access.title"), exact: true })).toBeVisible();
  await expect(page.getByText(en("access.invalid"))).toBeVisible();
  await expect(page.getByText(en("dashboard.connecting"))).toHaveCount(0);
  // No view opens before a sign-in, whatever the address names.
  await expect(mainNavigation(page)).toHaveCount(0);
  // Nothing was sent: no account operation, no shared read (no session was opened), no other request carrying it.
  expect(legacy.ops.calls).toEqual([]);
  expect(legacy.reads).toEqual([]);
  expect(legacy.shell.coordination.calls).toEqual([]);
  expect(JSON.stringify(legacy.shell.requests)).not.toContain(LEGACY_TOKEN);
  // The tab keeps it no longer.
  expect(await page.evaluate(() => JSON.stringify([location.href, Object.entries(sessionStorage), Object.entries(localStorage)]))).not.toContain(LEGACY_TOKEN);
  expect(legacy.shell.errors).toEqual([]);
});

test("installation dashboard: accounts the controller lists are shown on the same page until it refuses them", async ({ page }) => {
  const { ops, shell, held } = await mountInstallationAccounts(page, { accessToken: INSTALLATION_TOKEN });
  ops.mode = "allowed";
  // One column: the list or the detail.
  await page.setViewportSize({ width: 900, height: 800 });
  await openView(page, "accountAdmin.title");
  const accounts = accountsView(page);
  await expect(accounts.locator("[data-account-row]")).toHaveCount(20);
  await expect(accounts.locator("[data-accounts-not-enabled]")).toHaveCount(0);
  await expect(accounts.getByRole("button", { name: en("accountAdmin.create.open"), exact: true })).toBeEnabled();
  // This session is no account, so nothing speaks of the reader's own one.
  await expect(accounts).not.toContainText(en("accountAdmin.introOwn"));
  // Back from the detail finds the search as it was.
  const search = accounts.getByRole("searchbox", { name: en("accountAdmin.search"), exact: true });
  await search.fill("reader");
  await expect(accounts.locator("[data-account-row]")).toHaveCount(1);
  await row(page, "human-reader").focus();
  await page.keyboard.press("Enter");
  await expect(detailHeading(page, "human-reader")).toBeFocused();
  // Roles on a project are managed as an account, so no link leads there.
  await expect(accounts.getByRole("button", { name: en("accountAdmin.detail.manageRoles", { id: "fixture-web" }) })).toHaveCount(0);
  await accounts.getByRole("button", { name: en("accountAdmin.back"), exact: true }).click();
  await expect(row(page, "human-reader")).toBeFocused();
  await expect(search).toHaveValue("reader");
  await search.fill("");

  // A pending read is cancelled with the view; its late answer has nowhere to go.
  ops.override = call => (call.operation === "account.list" ? "hold" : null);
  await accounts.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expect.poll(() => held.length).toBe(1);
  await openView(page, "dashboard.navWorktrees");
  await expect(accounts).toHaveCount(0);
  await held[0]!.fulfill({ status: 200, json: { items: [], nextCursor: null } }).catch(() => undefined);
  ops.override = null;
  await openView(page, "accountAdmin.title");
  await expect(accountsView(page).locator("[data-account-row]")).toHaveCount(20);

  // An offered control is only a hint: the controller turns accounts off under the page, and its answer decides.
  ops.mode = "disabled";
  await accounts.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expectNotEnabled(page, "accountAdmin.notEnabled.nowToken", "accountAdmin.notEnabled.afterToken");
  await expect(accounts.locator("[data-account-row]")).toHaveCount(0);
  for (const call of ops.calls) expect(call).toMatchObject({ authorization: `Bearer ${INSTALLATION_TOKEN}`, productToken: null, key: null });
  expect(shell.errors).toEqual([]);
});

// ---------------------------------------------------------------------------
// Agent tokens (D3-1c): issue (replacement) and revocation in the account-mode
// Accounts view. The token is delivered once and shown only in the issue
// dialog's transient success view.
// ---------------------------------------------------------------------------

const ISSUE_PATH = "/api/operations/account.token_issue";
const issueCalls = (ops: AccountOperationsFixture) => ops.calls.filter(call => call.operation === "account.token_issue");
const revokeCalls = (ops: AccountOperationsFixture) => ops.calls.filter(call => call.operation === "account.token_revoke");
const issueDialog = (page: Page) => page.locator("[data-token-issue-dialog]");
const secretField = (page: Page) => page.locator("[data-token-secret]");

/** A recording clipboard: what the page wrote and how often, so a test can prove nothing is copied without a request. */
async function recordClipboard(page: Page) {
  await page.addInitScript(() => {
    const record = window as unknown as { __clipboardWrites: string[] };
    record.__clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (text: string) => { record.__clipboardWrites.push(text); return Promise.resolve(); } },
    });
  });
  return () => page.evaluate(() => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites.slice());
}

/** Every place the browser could keep a secret without the user asking: URL, storage, history state, cookies the page sees. */
async function persistedText(page: Page): Promise<string> {
  return page.evaluate(() => JSON.stringify([
    location.href, history.length, history.state, document.cookie,
    Object.entries(localStorage), Object.entries(sessionStorage),
  ]));
}
const pageText = (page: Page) => page.evaluate(() => document.documentElement.outerHTML);

async function openAgent(page: Page, id: string) {
  await row(page, id).click();
  await expect(detailHeading(page, id)).toBeFocused();
}

test("token issue: explicit replacement shows the token once in a transient view, copies only on request and leaves it nowhere else", async ({ page }) => {
  const logs: string[] = [];
  page.on("console", message => logs.push(message.text()));
  const clipboard = await recordClipboard(page);
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);

  // A human has no token controls; a disabled agent says why it cannot be given one.
  await openAgent(page, "human-reader");
  await expect(page.locator("[data-token-issue]")).toHaveCount(0);
  await openAgent(page, "agent-old");
  await expect(page.locator("[data-token-issue-note]")).toHaveText(en("accountAdmin.tokenIssue.disabled"));
  await expect(page.getByRole("button", { name: en("accountAdmin.tokenIssue.open") })).toHaveCount(0);

  await openAgent(page, "agent-ci");
  const detail = page.locator('[data-account-detail="agent-ci"]');
  const trigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  await trigger.click();
  const dialog = issueDialog(page);
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.title") })).toBeVisible();
  await expect(dialog.locator("[data-token-issue-target]")).toHaveText("agent-ci");
  await expect(dialog).toContainText(en("accountAdmin.tokenIssue.description"));
  // The label is validated as it is typed: too long blocks the submit, and nothing is sent.
  const label = dialog.getByLabel(en("accountAdmin.tokenIssue.label"));
  await expect(label).toBeFocused();
  await label.fill("x".repeat(121));
  await expect(dialog.locator('[data-token-label-problem="length"]')).toBeVisible();
  await expect(label).toHaveAttribute("aria-invalid", "true");
  const submit = dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  await expect(submit).toBeDisabled();
  await label.fill("  CI runner  ");
  await expect(dialog.locator("[data-token-label-problem]")).toHaveCount(0);
  // An expiry in the past is refused in the dialog; a future local time is sent as canonical UTC.
  const expiry = dialog.getByLabel(en("accountAdmin.tokenIssue.expiry"));
  await expiry.fill("2001-01-01T10:00");
  await submit.click();
  await expect(dialog.locator("[data-token-expiry-problem]")).toHaveText(en("accountAdmin.tokenIssue.expiryInvalid"));
  await expect(expiry).toBeFocused();
  expect(issueCalls(ops)).toHaveLength(0);
  await expiry.fill("2999-06-01T12:30");
  const expiresAt = await page.evaluate(() => new Date("2999-06-01T12:30").toISOString());
  const before = await persistedText(page);
  await submit.click();

  // The one-time view: its heading takes focus, the token is the one issued, and nothing was copied.
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.secretHeading") })).toBeFocused();
  expect(ops.issued).toHaveLength(1);
  const { token: secret, tokenId } = ops.issued[0]!;
  await expect(secretField(page)).toHaveValue(secret);
  await expect(dialog.getByLabel(en("accountAdmin.tokenIssue.secretLabel", { id: "agent-ci" }))).toHaveValue(secret);
  await expect(dialog.locator("[data-token-result-id]")).toContainText(tokenId);
  expect(issueCalls(ops).map(call => call.body)).toEqual([{ accountId: "agent-ci", label: "CI runner", expiresAt }]);
  expect(issueCalls(ops)[0]!.key).toMatch(UUID);
  expect(await clipboard()).toEqual([]);
  // The success notice names the IDs, never the token; the URL, storage and history do not change.
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenIssue.issued", { id: "agent-ci", tokenId: tokenId }));
  expect(await persistedText(page)).toBe(before);
  // The re-read behind the dialog shows the replacement: the new token active, every earlier one revoked.
  await expect(detail.locator("[data-account-tokens] li").first()).toContainText("CI runner");

  // A click beside the dialog does not throw the token away; Copy writes it, once, on request.
  await page.mouse.click(4, 4);
  await expect(secretField(page)).toHaveValue(secret);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.copy"), exact: true }).click();
  await expect(dialog.locator('[data-token-copy="copied"]')).toHaveText(en("accountAdmin.tokenIssue.copied"));
  expect(await clipboard()).toEqual([secret]);

  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.finish"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await pageText(page)).not.toContain(secret);
  expect(await persistedText(page)).not.toContain(secret);
  expect(logs.join("\n")).not.toContain(secret);
  expect(JSON.stringify(ops.calls)).not.toContain(secret);
  expect(JSON.stringify(fixture.requests)).not.toContain(secret);
  const stored = ops.accounts.get("agent-ci")!;
  expect(stored.tokens.filter(entry => entry.status === "active").map(entry => entry.tokenId)).toEqual([tokenId]);
  await expect(detail.locator(`[data-token-revoke]`)).toHaveCount(1);
  for (const call of ops.calls) expect(call).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.errors).toEqual([]);
});

test("token issue: a lost answer is retried with the same key only on request, yields a receipt without the token, and recovery is a new deliberate replacement", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const trigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  const dialog = issueDialog(page);

  // The first issue commits, and its answer, the only one carrying the token, is lost.
  ops.dropAnswers.add("account.token_issue");
  await trigger.focus();
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  expect(ops.issued).toHaveLength(1);
  // Nothing is retried on its own.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(issueCalls(ops)).toHaveLength(1);
  await expect(secretField(page)).toHaveCount(0);

  // An explicit retry of the same intent reuses the key; the replay returns the receipt alone.
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.receiptTitle") })).toBeFocused();
  await expect(dialog).toContainText(en("accountAdmin.tokenIssue.receiptHelp"));
  await expect(dialog.locator("[data-token-result-id]")).toContainText(ops.issued[0]!.tokenId);
  await expect(secretField(page)).toHaveCount(0);
  expect(ops.issued).toHaveLength(1);
  const [first, retry] = issueCalls(ops);
  expect(retry!.key).toBe(first!.key);
  expect(retry!.body).toEqual(first!.body);
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenIssue.receiptNotice", { id: "agent-ci", tokenId: ops.issued[0]!.tokenId }));
  expect(await pageText(page)).not.toContain(ops.issued[0]!.token);

  // Recovery: a deliberate new replacement, under a new key, sent only on submit.
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.newReplacement"), exact: true }).click();
  await expect(dialog.getByLabel(en("accountAdmin.tokenIssue.label"))).toBeFocused();
  expect(issueCalls(ops)).toHaveLength(2);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(secretField(page)).toHaveValue(ops.issued[1]!.token);
  const third = issueCalls(ops)[2]!;
  expect(third.key).toMatch(UUID);
  expect(third.key).not.toBe(first!.key);
  // Escape closes the one-time view, drops the token and returns focus to the trigger.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await pageText(page)).not.toContain(ops.issued[1]!.token);

  // After an uncertain attempt, editing a field is a different intent: no retry of the old key is offered or sent.
  ops.dropAnswers.add("account.token_issue");
  await trigger.click();
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toBeVisible();
  await dialog.getByLabel(en("accountAdmin.tokenIssue.label")).fill("deploy");
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.newReplacement"), exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(secretField(page)).toHaveValue(ops.issued[3]!.token);
  const [, , , uncertain, edited] = issueCalls(ops);
  expect(edited!.key).not.toBe(uncertain!.key);
  expect(edited!.body).toEqual({ accountId: "agent-ci", label: "deploy" });
  await dialog.getByRole("button", { name: en("common.close"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(fixture.errors).toEqual([]);
});

test("token issue: an explicit retry resends the first request after its expiry passed and gets the retained receipt; a new issue with that date is blocked", async ({ page }) => {
  // The browser clock stands still and moves only when the test moves it; timers keep running. The fixture controller
  // judges expiry by the real clock, for which 2028 is in the future.
  await page.clock.setFixedTime(new Date("2028-01-01T00:00:00.000Z"));
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const dialog = issueDialog(page);
  await page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  const expiry = dialog.getByLabel(en("accountAdmin.tokenIssue.expiry"));
  await expiry.fill("2028-01-03T00:00");
  const expiresAt = await page.evaluate(() => new Date("2028-01-03T00:00").toISOString());

  // The first issue commits, and its answer is lost.
  ops.dropAnswers.add("account.token_issue");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  const request = dialog.locator("[data-token-retry-request]");
  await expect(request).toContainText(en("accountAdmin.tokenIssue.retryExact"));
  await expect(request).toContainText(en("accountAdmin.tokenIssue.retryLabel", { label: "Agent token" }));
  expect(ops.issued).toHaveLength(1);

  // The expiry passes before the user retries; the retry still sends the first request unchanged, under its key.
  await page.clock.setFixedTime(new Date("2028-01-05T00:00:00.000Z"));
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.receiptTitle") })).toBeFocused();
  await expect(dialog.locator("[data-token-result-id]")).toContainText(ops.issued[0]!.tokenId);
  await expect(dialog).toContainText(en("accountAdmin.tokenIssue.receiptHelp"));
  const [first, retry] = issueCalls(ops);
  expect(first!.body).toEqual({ accountId: "agent-ci", expiresAt });
  expect(retry!.body).toEqual(first!.body);
  expect(retry!.key).toBe(first!.key);
  expect(ops.issued).toHaveLength(1);
  await expect(secretField(page)).toHaveCount(0);

  // A deliberate new replacement is a new issue: the same date, now past, is refused in the dialog and nothing is sent.
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.newReplacement"), exact: true }).click();
  await expect(expiry).toHaveValue("2028-01-03T00:00");
  await expect(dialog.locator("[data-token-retry-request]")).toHaveCount(0);
  const submit = dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  await submit.click();
  await expect(dialog.locator("[data-token-expiry-problem]")).toHaveText(en("accountAdmin.tokenIssue.expiryInvalid"));
  await expect(expiry).toBeFocused();
  expect(issueCalls(ops)).toHaveLength(2);
  // A changed date is a new intent under a fresh key.
  await expiry.fill("2028-02-01T00:00");
  const later = await page.evaluate(() => new Date("2028-02-01T00:00").toISOString());
  await submit.click();
  await expect(secretField(page)).toHaveValue(ops.issued[1]!.token);
  const third = issueCalls(ops)[2]!;
  expect(third.body).toEqual({ accountId: "agent-ci", expiresAt: later });
  expect(third.key).toMatch(UUID);
  expect(third.key).not.toBe(first!.key);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("token issue: a first request that never reached the controller is retried on request, issues a token and replaces whichever one is active then", async ({ page }) => {
  const ops = accountOperationsFixture();
  // No active token is shown when the dialog opens.
  ops.accounts.set("agent-ci", { ...ops.accounts.get("agent-ci")!, tokens: [], tokensTruncated: false });
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts", accountOperations: ops });
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const dialog = issueDialog(page);
  await page.getByRole("button", { name: en("accountAdmin.tokenIssue.open"), exact: true }).click();

  // The connection drops before the controller sees the request: nothing is issued, yet the browser cannot know that.
  let unreached = true;
  ops.override = call => (call.operation === "account.token_issue" && unreached ? "abort" : null);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.open"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  expect(ops.issued).toHaveLength(0);
  // The lost attempt may have left a token active: from now on the dialog says it replaces one.
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.newReplacement"), exact: true }).click();
  await expect(dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.open"), exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  expect(ops.issued).toHaveLength(0);
  const [first, lost] = issueCalls(ops);
  expect(lost!.key).not.toBe(first!.key);

  // Meanwhile another administrator issues a token.
  const newer = { tokenId: tokenIdOf(0x77), label: "newer", status: "active" as const, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null, revokedAt: null };
  ops.accounts.set("agent-ci", { ...ops.accounts.get("agent-ci")!, tokens: [newer] });

  // The controller has no record of the key, so the explicit retry runs as a new issue: it delivers a token and ends the newer one.
  unreached = false;
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.secretHeading") })).toBeFocused();
  expect(ops.issued).toHaveLength(1);
  await expect(secretField(page)).toHaveValue(ops.issued[0]!.token);
  const retry = issueCalls(ops)[2]!;
  expect(retry.key).toBe(lost!.key);
  expect(retry.body).toEqual(lost!.body);
  expect(issueCalls(ops)).toHaveLength(3);
  const stored = ops.accounts.get("agent-ci")!.tokens;
  expect(stored.filter(entry => entry.status === "active").map(entry => entry.tokenId)).toEqual([ops.issued[0]!.tokenId]);
  expect(stored.find(entry => entry.tokenId === newer.tokenId)?.status).toBe("revoked");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("token issue: a stale login, a refusal while the token is shown, a late answer and leaving the page never keep or show a token", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const dialog = issueDialog(page);
  try {
    await expect(rows(page)).toHaveCount(20);
    await openAgent(page, "agent-ci");
    const trigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });

    // A login older than ten minutes: guidance to sign in again, nothing issued.
    ops.loginStale = true;
    await trigger.click();
    await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.loginStale"));
    await expect(dialog.getByRole("button", { name: en("accountAdmin.reauthenticate") })).toBeVisible();
    expect(ops.issued).toHaveLength(0);
    ops.loginStale = false;
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();

    // The token is shown; then the re-read after the issue is refused: the token goes with the authority.
    ops.override = call => (call.operation === "account.list" && ops.issued.length === 1 ? forbidden() : null);
    await trigger.click();
    await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
    await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(ops.issued).toHaveLength(1);
    expect(await pageText(page)).not.toContain(ops.issued[0]!.token);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeFocused();

    // Restart. A read is pending, then an issue is sent and held by the server; the read's refusal closes the dialog.
    ops.override = null;
    await page.locator('[data-account-refusal="denied"]').getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await openAgent(page, "agent-ci");
    const lists = () => fixture.requests.filter(request => request.path === LIST_PATH).length;
    const listed = lists();
    fixture.holds.add(LIST_PATH);
    await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    await expect.poll(lists).toBe(listed + 1);
    ops.override = call => (call.operation === "account.token_issue" ? "hold" : null);
    await trigger.click();
    await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
    // The stale-login attempt, the shown issue and this held one.
    await expect.poll(() => issueCalls(ops).length).toBe(3);
    fixture.holds.delete(LIST_PATH);
    await fixture.releaseHeld(LIST_PATH, forbidden());
    await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
    await expect(dialog).toHaveCount(0);

    // Restart and open a new dialog; the issue sent before the refusal answers late, with a token: it is never shown.
    ops.override = null;
    await page.locator('[data-account-refusal="denied"]').getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await openAgent(page, "agent-ci");
    await trigger.click();
    await expect(dialog).toBeVisible();
    const lateId = tokenIdOf(0x999);
    const late = { accountId: "agent-ci", tokenId: lateId, expiresAt: null, token: `wts_${lateId}_${"c".repeat(64)}` };
    await fixture.releaseHeld(ISSUE_PATH, { status: 200, json: late });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
    await expect(dialog.getByLabel(en("accountAdmin.tokenIssue.label"))).toBeVisible();
    await expect(secretField(page)).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    expect(await pageText(page)).not.toContain(late.token);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    // Nothing was retried on its own.
    expect(issueCalls(ops)).toHaveLength(3);

    // Leaving the page with the token on screen drops it; coming back shows no token.
    await trigger.click();
    await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
    const shown = ops.issued.at(-1)!.token;
    await expect(secretField(page)).toHaveValue(shown);
    const address = page.url();
    await page.goto("about:blank");
    await page.goBack();
    await expect(page).toHaveURL(address);
    await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
    await expect(secretField(page)).toHaveCount(0);
    expect(await pageText(page)).not.toContain(shown);
    expect(await persistedText(page)).not.toContain(shown);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("token revoke: one exact token after an explicit confirmation, by keyboard, with already-revoked and unknown-token outcomes", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const detail = page.locator('[data-account-detail="agent-ci"]');
  const target = tokenIdOf(1);
  // Only active tokens offer a revocation, each named by its exact ID.
  await expect(detail.locator("[data-token-revoke]")).toHaveCount(7);
  await expect(detail.locator(`[data-token-revoke="${tokenIdOf(8)}"]`)).toHaveCount(0);
  const revoke = page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: target }), exact: true });
  await revoke.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenRevoke.title") })).toBeVisible();
  await expect(dialog.locator("[data-token-revoke-target]")).toHaveText(target);
  await expect(dialog).toContainText(LONG_LABEL);
  // Cancel sends nothing and returns focus to the token's own button.
  await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(revoke).toBeFocused();
  expect(revokeCalls(ops)).toHaveLength(0);

  // The token is revoked elsewhere meanwhile; the answer says nothing changed.
  const stored = ops.accounts.get("agent-ci")!;
  ops.accounts.set("agent-ci", { ...stored, tokens: stored.tokens.map(entry => (entry.tokenId === target ? { ...entry, status: "revoked", revokedAt: "2030-01-01T00:00:00.000Z" } : entry)) });
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenRevoke.unchanged", { id: "agent-ci", tokenId: target }));
  await expect(detailHeading(page, "agent-ci")).toBeFocused();
  await expect(revoke).toHaveCount(0);

  // An unknown token (removed from this account) is refused before any effect; the submit stays off.
  const other = tokenIdOf(2);
  await page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: other }), exact: true }).click();
  const current = ops.accounts.get("agent-ci")!;
  ops.accounts.set("agent-ci", { ...current, tokens: current.tokens.filter(entry => entry.tokenId !== other) });
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenRevoke.error.notFound"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // A revocation that changes the token.
  const third = tokenIdOf(3);
  await page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: third }), exact: true }).click();
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenRevoke.done", { id: "agent-ci", tokenId: third }));
  expect(ops.accounts.get("agent-ci")!.tokens.find(entry => entry.tokenId === third)!.status).toBe("revoked");
  const calls = revokeCalls(ops);
  expect(calls.map(call => call.body)).toEqual([
    { accountId: "agent-ci", tokenId: target }, { accountId: "agent-ci", tokenId: other }, { accountId: "agent-ci", tokenId: third },
  ]);
  expect(new Set(calls.map(call => call.key)).size).toBe(3);

  // Polish labels.
  await selectLanguage(page);
  await expect(page.getByRole("button", { name: translate("pl", "accountAdmin.tokenIssue.replace"), exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: translate("pl", "accountAdmin.tokenRevoke.openNamed", { id: tokenIdOf(4) }), exact: true })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

const accountsFocus = (page: Page) => page.locator("[data-accounts-focus]");
const savedBeforeLoss = (page: Page) => page.locator('[data-saved-before-loss="saved"]');
const detailReads = (ops: AccountOperationsFixture, id: string) => ops.calls.filter(call => call.operation === "account.get" && call.body.accountId === id).length;

test("token issue and revoke saved before another administrator took accounts:manage say only that the change was saved, never the token", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const self = ops.accounts.get(SELF_ID)!;
  const demote = () => ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } });
  const denied = page.locator('[data-account-refusal="denied"]');
  const issueTrigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  const readmit = async () => {
    ops.accounts.set(SELF_ID, self);
    await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    // Checking again re-proves access from scratch; the note belonged to the earlier attempt.
    await expect(savedBeforeLoss(page)).toHaveCount(0);
    await openAgent(page, "agent-ci");
  };
  const expectRefusedAfterSave = async (saved: boolean, ...hidden: string[]) => {
    await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
    await expect(accountsFocus(page)).toBeFocused();
    if (saved) await expect(savedBeforeLoss(page)).toHaveText(en("accountRoles.savedBeforeLoss"));
    else await expect(savedBeforeLoss(page)).toHaveCount(0);
    // Generic: neither the account nor the token is named, and it is not this account's own revocation.
    for (const text of hidden) await expect(page.getByText(text)).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.admin.selfRevoked"))).toHaveCount(0);
    await expect(rows(page)).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.locator("[data-token-issue-dialog], [data-token-revoke-dialog]")).toHaveCount(0);
  };
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");

  // A revocation commits; before its release another administrator takes this account's role, so the release is refused.
  const revoked = tokenIdOf(2);
  await page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: revoked }), exact: true }).click();
  let dialog = page.getByRole("alertdialog");
  ops.beforeRelease = () => { ops.beforeRelease = null; demote(); };
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expectRefusedAfterSave(true, "agent-ci", revoked);
  expect(ops.accounts.get("agent-ci")!.tokens.find(entry => entry.tokenId === revoked)!.status).toBe("revoked");

  // A revocation refused before it started confirms nothing.
  await readmit();
  const kept = tokenIdOf(3);
  await page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: kept }), exact: true }).click();
  dialog = page.getByRole("alertdialog");
  demote();
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expectRefusedAfterSave(false);
  expect(ops.accounts.get("agent-ci")!.tokens.find(entry => entry.tokenId === kept)!.status).toBe("active");

  // Neither does an issue refused before it started: no token exists to report.
  await readmit();
  await issueTrigger.click();
  demote();
  await issueDialog(page).getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expectRefusedAfterSave(false);
  expect(ops.issued).toHaveLength(0);

  // An issue commits and its release is refused: the token, delivered only in that answer, is never shown or kept.
  await readmit();
  await issueTrigger.click();
  ops.beforeRelease = () => { ops.beforeRelease = null; demote(); };
  await issueDialog(page).getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect.poll(() => ops.issued.length).toBe(1);
  const { token: secret, tokenId } = ops.issued[0]!;
  await expectRefusedAfterSave(true, "agent-ci", tokenId);
  await expect(secretField(page)).toHaveCount(0);
  expect(await pageText(page)).not.toContain(secret);
  expect(await persistedText(page)).not.toContain(secret);
  expect(ops.accounts.get("agent-ci")!.tokens.filter(entry => entry.status === "active").map(entry => entry.tokenId)).toEqual([tokenId]);

  // Each attempt was sent once, under its own key; nothing was replayed on its own.
  expect(revokeCalls(ops).map(call => call.body.tokenId)).toEqual([revoked, kept]);
  expect(issueCalls(ops)).toHaveLength(2);
  expect(new Set([...revokeCalls(ops), ...issueCalls(ops)].map(call => call.key)).size).toBe(4);
  for (const call of ops.calls) expect(call).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.errors).toEqual([]);
});

test("token issue: a first request answered request_in_progress keeps its key and exact input past the expiry, and only an explicit retry returns the receipt", async ({ page }) => {
  // The browser clock stands still and moves only when the test moves it; the fixture controller judges expiry by the real clock.
  await page.clock.setFixedTime(new Date("2028-01-01T00:00:00.000Z"));
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const dialog = issueDialog(page);
  await page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await dialog.getByLabel(en("accountAdmin.tokenIssue.label")).fill("runner");
  const expiry = dialog.getByLabel(en("accountAdmin.tokenIssue.expiry"));
  await expiry.fill("2028-01-03T00:00");
  const expiresAt = await page.evaluate(() => new Date("2028-01-03T00:00").toISOString());

  // An earlier delivery of this very key is still running at the controller: this answer says so and claims no outcome.
  ops.inProgressAnswers.add("account.token_issue");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.inProgress"));
  await expect(dialog.getByText(en("accountAdmin.tokenIssue.uncertain"))).toHaveCount(0);
  const request = dialog.locator("[data-token-retry-request]");
  await expect(request).toContainText(en("accountAdmin.tokenIssue.retryExact"));
  await expect(request).toContainText(en("accountAdmin.tokenIssue.retryLabel", { label: "runner" }));
  await expect(secretField(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(ops.issued).toHaveLength(1);
  expect(issueCalls(ops)).toHaveLength(1);

  // The expiry passes before the user retries; the explicit retry still sends the first request unchanged, under its key.
  await page.clock.setFixedTime(new Date("2028-01-05T00:00:00.000Z"));
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog.locator("[data-token-expiry-problem]")).toHaveCount(0);
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.receiptTitle") })).toBeFocused();
  await expect(dialog).toContainText(en("accountAdmin.tokenIssue.receiptHelp"));
  await expect(dialog.locator("[data-token-result-id]")).toContainText(ops.issued[0]!.tokenId);
  await expect(secretField(page)).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenIssue.receiptNotice", { id: "agent-ci", tokenId: ops.issued[0]!.tokenId }));
  const [first, retry] = issueCalls(ops);
  expect(first!.body).toEqual({ accountId: "agent-ci", label: "runner", expiresAt });
  expect(retry!.body).toEqual(first!.body);
  expect(retry!.key).toBe(first!.key);
  expect(issueCalls(ops)).toHaveLength(2);
  expect(ops.issued).toHaveLength(1);
  expect(await pageText(page)).not.toContain(ops.issued[0]!.token);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) {
  test(`token issue (${locale}): a retry met by previous_attempt_outcome_unknown says so distinctly, offers no retry of the same request, and recovers by a deliberate new replacement`, async ({ page }) => {
    const tr = (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values);
    // A message of its own in each language, not the lost-answer one.
    expect(tr("accountAdmin.tokenIssue.previousUnknown")).not.toBe(tr("accountAdmin.tokenIssue.uncertain"));
    expect(translate("pl", "accountAdmin.tokenIssue.previousUnknown")).not.toBe(translate("en", "accountAdmin.tokenIssue.previousUnknown"));
    const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    await expect(rows(page)).toHaveCount(20);
    if (locale === "pl") await selectLanguage(page);
    await row(page, "agent-ci").click();
    await expect(page.getByRole("heading", { name: tr("accountAdmin.detailHeading", { id: "agent-ci" }), exact: true })).toBeFocused();
    const trigger = page.getByRole("button", { name: tr("accountAdmin.tokenIssue.replace"), exact: true });
    const dialog = issueDialog(page);
    await trigger.click();

    // The first issue commits and its answer is lost.
    ops.dropAnswers.add("account.token_issue");
    await dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.replace"), exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(tr("accountAdmin.tokenIssue.uncertain"));
    expect(ops.issued).toHaveLength(1);

    // The controller no longer knows how that attempt ended: the retry of the same request is refused before replay.
    ops.override = call => (call.operation === "account.token_issue" && issueCalls(ops).length === 2
      ? publicError("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown") : null);
    await dialog.getByRole("button", { name: tr("accountAdmin.retrySame"), exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(tr("accountAdmin.tokenIssue.previousUnknown"));
    await expect(dialog.getByText(tr("accountAdmin.tokenIssue.uncertain"))).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: tr("accountAdmin.retrySame"), exact: true })).toHaveCount(0);
    // The one way on takes focus; no submit of another request is offered beside it.
    await expect(dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.newReplacement"), exact: true })).toBeFocused();
    await expect(dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.replace"), exact: true })).toHaveCount(0);
    await expect(secretField(page)).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    const [first, retry] = issueCalls(ops);
    expect(retry!.key).toBe(first!.key);
    expect(retry!.body).toEqual(first!.body);
    expect(ops.issued).toHaveLength(1);
    expect(issueCalls(ops)).toHaveLength(2);

    // Recovery is a deliberate new replacement: a new key, sent only on submit, and it delivers a token.
    ops.override = null;
    await dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.newReplacement"), exact: true }).click();
    await expect(dialog.getByLabel(tr("accountAdmin.tokenIssue.label"))).toBeFocused();
    expect(issueCalls(ops)).toHaveLength(2);
    await dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.replace"), exact: true }).click();
    await expect(dialog.getByRole("heading", { name: tr("accountAdmin.tokenIssue.secretHeading") })).toBeFocused();
    await expect(secretField(page)).toHaveValue(ops.issued[1]!.token);
    const third = issueCalls(ops)[2]!;
    expect(third.key).toMatch(UUID);
    expect(third.key).not.toBe(first!.key);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await pageText(page)).not.toContain(ops.issued[1]!.token);
    // Nothing was sent on its own: the first issue, its explicit retry and the deliberate replacement.
    expect(issueCalls(ops)).toHaveLength(3);
    expect(fixture.errors).toEqual([]);
  });
}

test("token issue: an agent disabled meanwhile is refused 409 account_disabled before any effect, with nothing to retry", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const dialog = issueDialog(page);
  await page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  ops.accounts.set("agent-ci", { ...ops.accounts.get("agent-ci")!, status: "disabled" });
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.error.disabled"));
  await expect(dialog.getByText(en("accountAdmin.tokenIssue.uncertain"))).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toHaveCount(0);
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  expect(ops.issued).toHaveLength(0);
  expect(issueCalls(ops)).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("token issue: cancelling an unresolved attempt re-reads the token metadata, and browser Back drops a shown token for good", async ({ page }) => {
  const fixture = await mountAccount(page, administrator);
  const ops = fixture.accountOperations;
  await expect(workspace(page)).toBeVisible();
  // A real change of view, so Back has an entry to return to.
  await openAccounts(page);
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const detail = page.locator('[data-account-detail="agent-ci"]');
  const trigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  const dialog = issueDialog(page);

  // The issue commits and its answer is lost; the user cancels instead of retrying.
  await trigger.click();
  await dialog.getByLabel(en("accountAdmin.tokenIssue.label")).fill("lost runner");
  ops.dropAnswers.add("account.token_issue");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  const reads = detailReads(ops, "agent-ci");
  await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // The metadata is read again, so the view shows what the lost attempt did: its token active, the earlier ones revoked.
  await expect.poll(() => detailReads(ops, "agent-ci")).toBeGreaterThan(reads);
  await expect(detail.locator("[data-account-tokens] li").first()).toContainText("lost runner");
  await expect(detail.locator("[data-token-revoke]")).toHaveCount(1);
  await expect(detail.locator(`[data-token-revoke="${ops.issued[0]!.tokenId}"]`)).toHaveCount(1);
  // Nothing claims a success, and nothing was retried.
  await expect(notice(page)).toHaveCount(0);
  expect(issueCalls(ops)).toHaveLength(1);
  expect(await pageText(page)).not.toContain(ops.issued[0]!.token);

  // A new issue shows its token; browser Back leaves the view, and Forward does not bring the token back.
  await trigger.click();
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  const shown = ops.issued[1]!.token;
  await expect(secretField(page)).toHaveValue(shown);
  await page.goBack();
  await expect(page).not.toHaveURL(/view=accounts/);
  await expect(workspace(page)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(secretField(page)).toHaveCount(0);
  expect(await pageText(page)).not.toContain(shown);
  await page.goForward();
  await expect(page).toHaveURL(/\?view=accounts$/);
  await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
  await expect(secretField(page)).toHaveCount(0);
  expect(await pageText(page)).not.toContain(shown);
  expect(await persistedText(page)).not.toContain(shown);
  expect(issueCalls(ops)).toHaveLength(2);
  expect(fixture.errors).toEqual([]);
});

// ---------------------------------------------------------------------------
// Provider sign-in (D3-1d): set up (`account.enroll`) or recover
// (`account.recover`) the sign-in of a human account from its detail in the
// account-mode Accounts view. The password is sent once and kept nowhere.
// ---------------------------------------------------------------------------

const ENROLL_PATH = "/api/operations/account.enroll";
const providerCalls = (ops: AccountOperationsFixture, operation: "account.enroll" | "account.recover") => ops.calls.filter(call => call.operation === operation);
const providerDialog = (page: Page) => page.locator("[data-provider-dialog]");
/** Surrounding spaces are part of the password: they must reach the server untrimmed. */
const PASSWORD = "  correct horse battery staple  ";
const NEW_PASSWORD = "an0ther long passphrase";
const field = (dialog: Locator, key: TranslationKey) => dialog.getByLabel(en(key), { exact: true });
/** Hold the dialog's two password inputs, so that whatever removes them can be checked to have emptied them too. */
async function holdSecretInputs(dialog: Locator, first: "accountAdmin.provider.password" | "accountAdmin.provider.newPassword"): Promise<HeldNode[]> {
  return [await field(dialog, first).elementHandle(), await field(dialog, "accountAdmin.provider.repeat").elementHandle()];
}
async function expectDetachedEmpty(nodes: HeldNode[]): Promise<void> {
  for (const node of nodes) expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([false, ""]);
}
/** A session-storage key the Back check below writes booleans to, and removes before anything inspects storage. */
const HIDE_PROBE = "test:provider-inputs-at-pagehide";
const enrollButton = (page: Page) => page.getByRole("button", { name: en("accountAdmin.provider.enroll"), exact: true });
const recoverButton = (page: Page) => page.getByRole("button", { name: en("accountAdmin.provider.recover"), exact: true });

async function openHuman(page: Page, id: string) {
  await row(page, id).click();
  await expect(detailHeading(page, id)).toBeFocused();
}
async function fillEnrollment(dialog: Locator, values: { email: string; name: string; password: string }) {
  await field(dialog, "accountAdmin.provider.email").fill(values.email);
  await field(dialog, "accountAdmin.provider.name").fill(values.name);
  await field(dialog, "accountAdmin.provider.password").fill(values.password);
  await field(dialog, "accountAdmin.provider.repeat").fill(values.password);
}
async function fillRecovery(dialog: Locator, password: string) {
  await field(dialog, "accountAdmin.provider.newPassword").fill(password);
  await field(dialog, "accountAdmin.provider.repeat").fill(password);
}

test("sign-in setup: only an active human without a sign-in offers it; the email is normalized and the password sent untrimmed, once, and kept nowhere", async ({ page }) => {
  const logs: string[] = [];
  page.on("console", message => logs.push(message.text()));
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  ops.accounts.set("user-02", { ...ops.accounts.get("user-02")!, status: "disabled" });
  ops.accounts.set("user-03", { ...ops.accounts.get("user-03")!, enrollment: "revoked" });
  await expect(rows(page)).toHaveCount(20);

  // An agent has no sign-in section; a disabled human and a revoked sign-in say why nothing is offered.
  await openHuman(page, "agent-ci");
  await expect(page.locator("[data-provider-credential]")).toHaveCount(0);
  await openHuman(page, "user-02");
  await expect(page.locator('[data-provider-note="disabled"]')).toHaveText(en("accountAdmin.provider.disabledNote"));
  await expect(page.locator("[data-provider-open]")).toHaveCount(0);
  await openHuman(page, "user-03");
  await expect(page.locator('[data-provider-note="revoked"]')).toHaveText(en("accountAdmin.provider.revokedNote"));
  await expect(page.locator("[data-provider-open]")).toHaveCount(0);
  await openHuman(page, "user-01");
  await expect(page.locator("[data-provider-open]")).toHaveAttribute("data-provider-open", "recover");
  await expect(enrollButton(page)).toHaveCount(0);

  await openHuman(page, "human-reader");
  const detail = page.locator('[data-account-detail="human-reader"]');
  await expect(detail).toContainText(en("accountAdmin.enrollment.absent"));
  await expect(recoverButton(page)).toHaveCount(0);
  await enrollButton(page).click();
  const dialog = providerDialog(page);
  await expect(dialog).toHaveAttribute("data-provider-dialog", "enroll");
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.provider.enrollTitle") })).toBeVisible();
  await expect(dialog).toContainText(en("accountAdmin.provider.enrollDescription"));
  await expect(dialog.locator("[data-provider-target]")).toHaveText("human-reader");
  const email = field(dialog, "accountAdmin.provider.email");
  const name = field(dialog, "accountAdmin.provider.name");
  const password = field(dialog, "accountAdmin.provider.password");
  const repeat = field(dialog, "accountAdmin.provider.repeat");
  await expect(email).toBeFocused();
  const submit = dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true });

  // Nothing is sent until every field holds: each problem is named in words and focus goes to the first.
  await submit.click();
  await expect(dialog.locator('[data-provider-problem="email"]')).toHaveText(en("accountAdmin.provider.problem.emailRequired"));
  await expect(dialog.locator('[data-provider-problem="name"]')).toHaveText(en("accountAdmin.provider.problem.nameRequired"));
  await expect(dialog.locator('[data-provider-problem="password"]')).toHaveText(en("accountAdmin.provider.problem.passwordShort", { min: 12 }));
  await expect(email).toBeFocused();
  await expect(email).toHaveAttribute("aria-invalid", "true");
  await email.fill("ada lovelace@example.test");
  await expect(dialog.locator('[data-provider-problem="email"]')).toHaveText(en("accountAdmin.provider.problem.emailFormat"));
  await email.fill("  Ada.Lovelace@Example.TEST ");
  await name.fill("  Ada Lovelace  ");
  await password.fill(PASSWORD);
  // Differing only in the surrounding spaces is a different password.
  await repeat.fill(PASSWORD.trim());
  await submit.click();
  await expect(dialog.locator('[data-provider-problem="repeat"]')).toHaveText(en("accountAdmin.provider.problem.repeatMismatch"));
  await expect(repeat).toBeFocused();
  await repeat.fill(PASSWORD);
  await expect(dialog.locator("[data-provider-problem]")).toHaveCount(0);
  expect(providerCalls(ops, "account.enroll")).toHaveLength(0);

  // The passwords stay masked until the user asks to see them; no field is named or offered to autofill.
  const reveal = dialog.getByRole("button", { name: en("accountAdmin.provider.reveal"), exact: true });
  await expect(password).toHaveAttribute("type", "password");
  await expect(reveal).toHaveAttribute("aria-pressed", "false");
  await reveal.click();
  await expect(reveal).toHaveAttribute("aria-pressed", "true");
  await expect(password).toHaveAttribute("type", "text");
  await expect(repeat).toHaveAttribute("type", "text");
  await reveal.click();
  await expect(password).toHaveAttribute("type", "password");
  await expect(repeat).toHaveAttribute("type", "password");
  for (const input of [email, name, password, repeat]) {
    await expect(input).toHaveAttribute("autocomplete", "off");
    expect(await input.getAttribute("name")).toBeNull();
  }

  const before = await persistedText(page);
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.enrolled", { id: "human-reader" }));
  // The same control now offers recovery and has focus back; the re-read shows the sign-in.
  await expect(recoverButton(page)).toBeFocused();
  await expect(detail).toContainText(en("accountAdmin.enrollment.active"));
  const [call] = providerCalls(ops, "account.enroll");
  expect(call!.body).toEqual({ accountId: "human-reader", email: "ada.lovelace@example.test", name: "Ada Lovelace", password: PASSWORD });
  expect(call!.key).toMatch(UUID);
  expect(ops.providerChanges).toEqual([{ operation: "account.enroll", accountId: "human-reader", factors: null, revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
  // Sent in that one body only: not in the notice, the page, the URL, storage, history, the console or the retained receipt.
  expect(fixture.requests.filter(request => JSON.stringify(request.body).includes(PASSWORD.trim()))).toHaveLength(1);
  expect(await persistedText(page)).toBe(before);
  expect(await pageText(page)).not.toContain(PASSWORD.trim());
  expect(logs.join("\n")).not.toContain(PASSWORD.trim());
  expect(JSON.stringify([...ops.retained.values()])).not.toContain(PASSWORD.trim());
  for (const entry of ops.calls) expect(entry).toMatchObject({ authorization: null, productToken: null });

  // Polish labels.
  await selectLanguage(page);
  await expect(page.getByRole("button", { name: translate("pl", "accountAdmin.provider.recover"), exact: true })).toBeVisible();
  await expect(page.locator("[data-provider-credential]")).toContainText(translate("pl", "accountAdmin.provider.heading"));
  expect(fixture.errors).toEqual([]);
});

test("password recovery keeps the factors unless removing them is confirmed by the account ID; refusals before any effect change nothing", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "user-01");
  const dialog = providerDialog(page);
  const preserve = dialog.getByRole("radio", { name: en("accountAdmin.provider.factors.preserve") });
  const reset = dialog.getByRole("radio", { name: en("accountAdmin.provider.factors.reset") });
  const recoverSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true });

  // The default keeps the verification code and passkeys, and says so in the request.
  await recoverButton(page).click();
  await expect(dialog).toHaveAttribute("data-provider-dialog", "recover");
  await expect(field(dialog, "accountAdmin.provider.newPassword")).toBeFocused();
  await expect(dialog.locator("[data-provider-self]")).toHaveCount(0);
  await expect(preserve).toBeChecked();
  await expect(dialog.locator("[data-provider-reset]")).toHaveCount(0);
  await fillRecovery(dialog, NEW_PASSWORD);
  await recoverSubmit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.recovered", { id: "user-01" }));
  await expect(recoverButton(page)).toBeFocused();
  expect(providerCalls(ops, "account.recover").map(call => call.body)).toEqual([{ accountId: "user-01", newPassword: NEW_PASSWORD, factors: "preserve" }]);

  // Removing them is destructive: the dialog says so and needs the exact account ID typed.
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  await reset.check();
  await expect(dialog.locator("[data-provider-reset]")).toContainText(en("accountAdmin.provider.resetWarning"));
  const resetSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.resetSubmit"), exact: true });
  await expect(resetSubmit).toBeDisabled();
  const confirm = field(dialog, "accountAdmin.provider.resetConfirm");
  await confirm.fill("user-1");
  await expect(resetSubmit).toBeDisabled();
  // Choosing to keep them forgets the confirmation.
  await preserve.check();
  await expect(dialog.locator("[data-provider-reset]")).toHaveCount(0);
  await reset.check();
  await expect(confirm).toHaveValue("");
  await confirm.fill("user-01");
  await expect(resetSubmit).toBeEnabled();
  await resetSubmit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.recoveredReset", { id: "user-01" }));
  const recovers = providerCalls(ops, "account.recover");
  expect(recovers.at(-1)!.body).toEqual({ accountId: "user-01", newPassword: NEW_PASSWORD, factors: "reset" });
  expect(ops.providerChanges.map(change => change.factors)).toEqual(["preserve", "reset"]);
  // Two intents, two keys.
  expect(new Set(recovers.map(entry => entry.key)).size).toBe(2);

  // The provider cannot set passwords here: refused before any effect, in words, with nothing to retry.
  ops.recoveryAvailable = false;
  await recoverButton(page).click();
  await expect(notice(page)).toHaveCount(0);
  await fillRecovery(dialog, NEW_PASSWORD);
  await recoverSubmit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.error.recoveryUnavailable"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame") })).toHaveCount(0);
  await expect(recoverSubmit).toBeEnabled();
  expect(ops.providerChanges).toHaveLength(2);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(recoverButton(page)).toBeFocused();
  ops.recoveryAvailable = true;

  // An email another account uses is refused on that field; editing it is a new request with a new key.
  await openHuman(page, "human-reader");
  await enrollButton(page).click();
  const email = field(dialog, "accountAdmin.provider.email");
  await fillEnrollment(dialog, { email: "USER-01@example.test", name: "Reader", password: PASSWORD });
  const enrollSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true });
  await enrollSubmit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.error.emailInUse"));
  await expect(email).toHaveAttribute("aria-invalid", "true");
  await email.fill("reader@example.test");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(email).not.toHaveAttribute("aria-invalid", "true");
  await enrollSubmit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.enrolled", { id: "human-reader" }));
  const enrolls = providerCalls(ops, "account.enroll");
  expect(enrolls.map(entry => entry.body.email)).toEqual(["user-01@example.test", "reader@example.test"]);
  expect(enrolls[0]!.key).not.toBe(enrolls[1]!.key);
  expect(ops.emails.get("human-reader")).toBe("reader@example.test");

  // A login older than ten minutes: guidance to sign in again, nothing changed.
  ops.loginStale = true;
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  await recoverSubmit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.loginStale"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.reauthenticate") })).toBeVisible();
  expect(ops.providerChanges).toHaveLength(3);
  ops.loginStale = false;
  await page.keyboard.press("Escape");
  await expect(recoverButton(page)).toBeFocused();
  for (const entry of ops.calls) expect(entry).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.errors).toEqual([]);
});

for (const [answer, refusal, expected, locale] of [
  ["receipt", null, "accountAdmin.provider.selfRecovered", "en"],
  ["refusal stating the commit", publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "committed"), "accountAdmin.provider.selfRecovered", "pl"],
  // Neither is an error the controller can release, so nothing either body claims is believed: an unknown effect is only
  // `outcome_unknown`, and once an effect committed no retry is safe. The 401 alone leaves the outcome unknown.
  ["non-contract 401 claiming an unknown effect", publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "unknown"), "accountAdmin.provider.selfRecoverUncertain", "en"],
  ["non-contract 401 claiming a commit with a safe retry", publicError("unauthenticated", 401, "invalid_credential", "retry", "committed"), "accountAdmin.provider.selfRecoverUncertain", "en"],
] as const) {
  test(`recovering one's own password says beforehand that it ends this session, and a ${answer} returns to sign-in saying what is known`, async ({ page }) => {
    const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    const tr = (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values);
    // The provider ends the sessions of the recovered account.
    ops.onRecovered = accountId => { if (accountId === fixture.session?.principal.id) fixture.session = null; };
    if (refusal !== null) {
      ops.override = call => {
        if (call.operation !== "account.recover") return null;
        ops.override = null;
        const committed = answerAccountOperation(ops, call);
        expect(committed).toMatchObject({ status: 200 });
        // The release finds the session gone: the refusal states that the change was made, or its body cannot be believed.
        return refusal;
      };
    }
    await expect(rows(page)).toHaveCount(20);
    if (locale === "pl") await selectLanguage(page);
    await row(page, SELF_ID).click();
    await expect(page.getByRole("heading", { name: tr("accountAdmin.detailHeading", { id: SELF_ID }), exact: true })).toBeFocused();
    await expect(page.locator("[data-provider-credential]")).toContainText(tr("accountAdmin.provider.selfRecoverHelp"));
    await page.getByRole("button", { name: tr("accountAdmin.provider.recover"), exact: true }).click();
    const dialog = providerDialog(page);
    await expect(dialog.locator("[data-provider-self]")).toHaveText(tr("accountAdmin.provider.self"));
    const password = dialog.getByLabel(tr("accountAdmin.provider.newPassword"), { exact: true });
    // One's own new password may go to a password manager.
    await expect(password).toHaveAttribute("autocomplete", "new-password");
    await password.fill(NEW_PASSWORD);
    await dialog.getByLabel(tr("accountAdmin.provider.repeat"), { exact: true }).fill(NEW_PASSWORD);
    await dialog.getByRole("button", { name: tr("accountAdmin.provider.recoverSubmit"), exact: true }).click();
    await expect(page.getByRole("heading", { name: tr("account.title") })).toBeVisible();
    // Only a validated receipt or an answer stating the commit is a confirmed recovery; neither is an ordinary expiry.
    await expectSignInNotice(page, tr(expected), expected === "accountAdmin.provider.selfRecovered" ? "success" : "caution");
    await expect(page.getByText(tr("account.sessionLost"))).toHaveCount(0);
    if (expected !== "accountAdmin.provider.selfRecovered") await expect(page.getByText(tr("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect(ops.providerChanges).toEqual([{ operation: "account.recover", accountId: SELF_ID, factors: "preserve", revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    // Sent once (the override replays nothing), and kept nowhere.
    expect(fixture.requests.filter(request => request.path === "/api/operations/account.recover")).toHaveLength(1);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
    expect(fixture.errors).toEqual([]);
  });
}

test("recovering one's own password answered by a non-contract 403 claiming an unauthenticated commit is an access denial that confirms nothing", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const denied = page.locator('[data-account-refusal="denied"]');
  // `unauthenticated` is released only with 401: the body is not believed. The 403 alone says that authority was lost
  // with the outcome unknown, so it is neither the end of this session nor a confirmed, or saved, recovery.
  ops.override = call => {
    if (call.operation !== "account.recover") return null;
    ops.override = null;
    expect(answerAccountOperation(ops, call)).toMatchObject({ status: 200 });
    return publicError("unauthenticated", 403, "invalid_credential", "reauthenticate", "committed");
  };
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, SELF_ID);
  await recoverButton(page).click();
  const dialog = providerDialog(page);
  await expect(dialog.locator("[data-provider-self]")).toHaveText(en("accountAdmin.provider.self"));
  await fillRecovery(dialog, NEW_PASSWORD);
  await dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true }).click();
  await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
  await expect(dialog).toHaveCount(0);
  await expect(accountsFocus(page)).toBeFocused();
  // No saved confirmation of any kind: the 403 does not state a committed effect.
  await expect(page.locator("[data-saved-before-loss]")).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(signInNotice(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: en("account.title") })).toHaveCount(0);
  await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
  await expect(page.getByText(en("accountAdmin.provider.selfRecoverUncertain"))).toHaveCount(0);
  // Sent once and committed once. The override asks for the simulated commit through `answerAccountOperation`, which
  // logs that same call a second time, so the one request is counted where it was sent, not in the operation log.
  expect(fixture.requests.filter(request => request.path === "/api/operations/account.recover")).toHaveLength(1);
  expect(new Set(providerCalls(ops, "account.recover").map(call => call.key)).size).toBe(1);
  expect(ops.providerChanges).toEqual([{ operation: "account.recover", accountId: SELF_ID, factors: "preserve", revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
  expect(await pageText(page)).not.toContain(NEW_PASSWORD);
  expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
  expect(fixture.errors).toEqual([]);
});

/** Open the recovery of one human account, then send it with its answer lost: the change commits and the dialog cannot tell. */
async function loseRecoveryAnswer(page: Page, ops: AccountOperationsFixture, accountId: string): Promise<Locator> {
  await openHuman(page, accountId);
  await recoverButton(page).click();
  const dialog = providerDialog(page);
  await fillRecovery(dialog, NEW_PASSWORD);
  ops.dropAnswers.add("account.recover");
  await dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: en("accountAdmin.provider.uncertain") })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toBeVisible();
  expect(ops.providerChanges).toEqual([{ operation: "account.recover", accountId, factors: "preserve", revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
  return dialog;
}
const accountReads = (ops: AccountOperationsFixture) => ops.calls.filter(call => call.operation === "account.list" || call.operation === "account.get").length;

for (const branch of ["retry", "cancel"] as const) {
  test(`recovering one's own password: after a lost first answer, a bare lost session on the ${branch === "retry" ? "exact retry" : "re-read Cancel starts"} still says the outcome is unknown`, async ({ page }) => {
    const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    await expect(rows(page)).toHaveCount(20);
    const dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
    // The commit ended this session at the provider; the browser learns it only from the next answer, a plain 401 without any effect.
    fixture.session = null;
    const reads = accountReads(ops);
    if (branch === "retry") await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
    else await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
    // Neither an ordinary expiry nor a success: the first attempt may be what ended the session.
    await expectSignInNotice(page, en("accountAdmin.provider.selfRecoverUncertain"), "caution");
    await expect(page.getByText(en("account.sessionLost"))).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    const recovers = providerCalls(ops, "account.recover");
    if (branch === "retry") {
      // The explicit retry resent the exact request under its key, and nothing else was sent.
      expect(recovers).toHaveLength(2);
      expect(recovers[1]!.key).toBe(recovers[0]!.key);
      expect(recovers[1]!.body).toEqual(recovers[0]!.body);
    } else {
      // Cancel only read: no recovery was sent again.
      expect(recovers).toHaveLength(1);
      expect(accountReads(ops)).toBeGreaterThan(reads);
    }
    expect(ops.providerChanges).toHaveLength(1);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
    expect(fixture.errors).toEqual([]);
  });
}

for (const control of ["another account", "a later read"] as const) {
  test(`a lost recovery answer leaves an unrelated lost session neutral: ${control}`, async ({ page }) => {
    const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    await expect(rows(page)).toHaveCount(20);
    const cancel = (dialog: Locator) => dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    if (control === "another account") {
      // Another person's recovery cannot end this session: a lost session on the re-read after Cancel is an ordinary expiry.
      const dialog = await loseRecoveryAnswer(page, ops, "user-01");
      fixture.session = null;
      await cancel(dialog);
    } else {
      // One's own recovery whose answer was lost, while the session survives: the re-read after Cancel succeeds and ends that check.
      const dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
      const reads = detailReads(ops, SELF_ID);
      await cancel(dialog);
      await expect(dialog).toHaveCount(0);
      await expect(recoverButton(page)).toBeFocused();
      await expect.poll(() => detailReads(ops, SELF_ID)).toBeGreaterThan(reads);
      // A later expiry, met by an explicit refresh, is not that recovery's.
      fixture.session = null;
      await page.locator("[data-account-administration]").getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    }
    await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
    await expectSignInNotice(page, en("account.sessionLost"), "neutral");
    await expect(page.getByText(en("accountAdmin.provider.selfRecoverUncertain"))).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    expect(providerCalls(ops, "account.recover")).toHaveLength(1);
    expect(fixture.errors).toEqual([]);
  });
}

// A page kept for Back and Forward is hidden and later shown again as the same document: `persisted` on both events.
const RECOVER_PATH = "/api/operations/account.recover";
const DETAIL_PATH = "/api/operations/account.get";
/**
 * Hide the page and count the requests the page sends while the event is dispatched, its synchronous renders and
 * effects included. Only this page's own `fetch` is counted; the original is restored before the count is returned.
 */
const hidePage = (page: Page) => page.evaluate(() => {
  const original = window.fetch;
  let sent = 0;
  window.fetch = ((...args: Parameters<typeof fetch>) => { sent += 1; return original(...args); }) as typeof fetch;
  try {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  } finally {
    window.fetch = original;
  }
  return sent;
});
const showPage = (page: Page) => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
const accountsRefresh = (page: Page) => page.locator("[data-account-administration]").getByRole("button", { name: en("accountAdmin.refresh"), exact: true });
const sessionLostAnswer = () => publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null);

for (const moment of ["after its answer was lost", "while it runs"] as const) {
  test(`recovering one's own password: a page hidden ${moment} and restored to a lost session says the outcome is unknown; hiding sends nothing and keeps no password`, async ({ page }) => {
    const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    try {
      await expect(rows(page)).toHaveCount(20);
      let dialog: Locator;
      if (moment === "after its answer was lost") {
        dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
        // The commit ended this session at the provider; the browser has not learned it yet.
        fixture.session = null;
      } else {
        // The recovery commits, which ends this session at the provider, and its answer is still on the way.
        ops.onRecovered = accountId => { if (accountId === fixture.session?.principal.id) fixture.session = null; };
        ops.override = call => {
          if (call.operation !== "account.recover") return null;
          ops.override = null;
          expect(answerAccountOperation(ops, call)).toMatchObject({ status: 200 });
          return "hold";
        };
        await openHuman(page, SELF_ID);
        await recoverButton(page).click();
        dialog = providerDialog(page);
        await fillRecovery(dialog, NEW_PASSWORD);
        await dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true }).click();
        await expect.poll(() => fixture.requests.filter(request => request.path === RECOVER_PATH).length).toBe(1);
        await expect(field(dialog, "accountAdmin.provider.newPassword")).toBeDisabled();
      }
      const inputs = await holdSecretInputs(dialog, "accountAdmin.provider.newPassword");

      // Hiding closes the dialog, empties both detached inputs, and sends nothing: no read, no retry.
      expect(await hidePage(page)).toBe(0);
      await expect(dialog).toHaveCount(0);
      await expectDetachedEmpty(inputs);
      await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
      await expect(signInNotice(page)).toHaveCount(0);
      if (moment === "while it runs") {
        // Hiding abandoned the running attempt: its receipt, arriving now, reaches no one and confirms nothing.
        await fixture.releaseHeld(RECOVER_PATH, { status: 200, json: { accountId: SELF_ID, revision: "f".repeat(32) } });
        await expect(notice(page)).toHaveCount(0);
        await expect(signInNotice(page)).toHaveCount(0);
      }

      // The restored page re-reads; the lost session it meets may be the recovery's own commit.
      await showPage(page);
      await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
      await expectSignInNotice(page, en("accountAdmin.provider.selfRecoverUncertain"), "caution");
      await expect(page.getByText(en("account.sessionLost"))).toHaveCount(0);
      await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
      // One recovery was sent and never again. The override in the running case asks for the simulated commit through
      // `answerAccountOperation`, which logs that call a second time, so the request is counted where it was sent.
      expect(fixture.requests.filter(request => request.path === RECOVER_PATH)).toHaveLength(1);
      expect(new Set(providerCalls(ops, "account.recover").map(call => call.key)).size).toBe(1);
      expect(ops.providerChanges).toEqual([{ operation: "account.recover", accountId: SELF_ID, factors: "preserve", revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
      expect(await pageText(page)).not.toContain(NEW_PASSWORD);
      expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
      expect(fixture.errors).toEqual([]);
    } finally {
      fixture.holds.clear();
      await fixture.releaseHeld();
    }
  });
}

test("recovering one's own password: the re-read Cancel starts, still running when the page is hidden, hands its unknown outcome to the restored page's re-read", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const detailRequests = () => fixture.requests.filter(request => request.path === DETAIL_PATH).length;
  try {
    await expect(rows(page)).toHaveCount(20);
    const dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
    fixture.session = null;
    for (const path of [LIST_PATH, DETAIL_PATH]) fixture.holds.add(path);
    const before = detailRequests();
    await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(detailRequests).toBe(before + 1);
    // The dialog is gone: hiding sends nothing, and the held re-read stays unanswered across it.
    expect(await hidePage(page)).toBe(0);
    await showPage(page);
    // The restored page's re-read replaces the held one and answers the same question.
    await expect.poll(detailRequests).toBe(before + 2);
    fixture.holds.clear();
    // The replaced reads were abandoned and cannot be answered; the restored page's reads meet the lost session.
    await fixture.releaseHeld(LIST_PATH, sessionLostAnswer());
    await fixture.releaseHeld(DETAIL_PATH, sessionLostAnswer());
    await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
    await expectSignInNotice(page, en("accountAdmin.provider.selfRecoverUncertain"), "caution");
    await expect(page.getByText(en("account.sessionLost"))).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    expect(providerCalls(ops, "account.recover")).toHaveLength(1);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

for (const control of ["another account", "no attempt", "a surviving session", "a refusal and restart"] as const) {
  test(`a page hidden and restored to a lost session stays neutral after ${control}`, async ({ page }) => {
    const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    const denied = page.locator('[data-account-refusal="denied"]');
    await expect(rows(page)).toHaveCount(20);
    if (control === "another account") {
      // Another person's recovery cannot end this session, whatever its outcome.
      const dialog = await loseRecoveryAnswer(page, ops, "user-01");
      expect(await hidePage(page)).toBe(0);
      await expect(dialog).toHaveCount(0);
    } else if (control === "no attempt") {
      // One's own recovery typed but never sent: nothing can have ended the session.
      await openHuman(page, SELF_ID);
      await recoverButton(page).click();
      const dialog = providerDialog(page);
      await fillRecovery(dialog, NEW_PASSWORD);
      const inputs = await holdSecretInputs(dialog, "accountAdmin.provider.newPassword");
      expect(await hidePage(page)).toBe(0);
      await expect(dialog).toHaveCount(0);
      await expectDetachedEmpty(inputs);
    } else {
      const dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
      expect(await hidePage(page)).toBe(0);
      await expect(dialog).toHaveCount(0);
      if (control === "a surviving session") {
        // The session survived the recovery: the restored page's re-read succeeds and has used the hint up.
        const reads = detailReads(ops, SELF_ID);
        await showPage(page);
        await expect.poll(() => detailReads(ops, SELF_ID)).toBeGreaterThan(reads);
        // An explicit refresh, still signed in, replaces that re-read; the next hide and restore meets a later expiry.
        const refreshed = detailReads(ops, SELF_ID);
        await accountsRefresh(page).click();
        await expect.poll(() => detailReads(ops, SELF_ID)).toBeGreaterThan(refreshed);
        expect(await hidePage(page)).toBe(0);
      } else {
        // A refusal clears the hint with the rows; the restart proves access again without it.
        ops.mode = "denied";
        await accountsRefresh(page).click();
        await expect(denied).toBeVisible();
        ops.mode = "allowed";
        await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
        await expect(rows(page)).toHaveCount(20);
      }
    }
    fixture.session = null;
    await showPage(page);
    await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
    await expectSignInNotice(page, en("account.sessionLost"), "neutral");
    await expect(page.getByText(en("accountAdmin.provider.selfRecoverUncertain"))).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    expect(providerCalls(ops, "account.recover")).toHaveLength(control === "no attempt" ? 0 : 1);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(fixture.errors).toEqual([]);
  });
}

test("sign-in setup: a lost answer is retried with the same key and exact request only on request; an edit is a new request; a forgotten outcome offers no retry", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "human-reader");
  const dialog = providerDialog(page);
  const attempt = dialog.getByRole("alert");
  const retrySame = dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true });

  // The enrollment commits and its answer is lost.
  await enrollButton(page).click();
  await fillEnrollment(dialog, { email: "Ada@Example.test", name: "Ada", password: PASSWORD });
  ops.dropAnswers.add("account.enroll");
  await dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true }).click();
  await expect(attempt).toContainText(en("accountAdmin.provider.uncertain"));
  // What a retry sends, without the password.
  await expect(dialog.locator("[data-provider-retry-request]")).toContainText(en("accountAdmin.provider.retryEnroll", { email: "ada@example.test", name: "Ada" }));
  await expect(dialog.locator("[data-provider-retry-request]")).not.toContainText(PASSWORD.trim());
  // A retry is not always a replay: what a first request that never arrived, or an expired result, means here.
  await expect(dialog.locator("[data-provider-retry-effect]")).toHaveText(en("accountAdmin.provider.retryEffect.enroll"));
  await expect(notice(page)).toHaveCount(0);
  expect(ops.providerChanges).toHaveLength(1);
  expect(providerCalls(ops, "account.enroll")).toHaveLength(1);

  // The explicit retry: the same key and body; the retained receipt answers it, so nothing is enrolled twice.
  await retrySame.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.enrolled", { id: "human-reader" }));
  const [first, retry] = providerCalls(ops, "account.enroll");
  expect(retry!.key).toBe(first!.key);
  expect(retry!.body).toEqual(first!.body);
  expect(ops.providerChanges).toHaveLength(1);

  // A recovery whose first delivery is still running: a retry would learn its outcome, but an edit is a new request with a new key.
  await expect(recoverButton(page)).toBeFocused();
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  ops.inProgressAnswers.add("account.recover");
  const recoverSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true });
  await recoverSubmit.click();
  await expect(attempt).toContainText(en("accountAdmin.provider.inProgress"));
  await expect(retrySame).toBeVisible();
  await expect(dialog.locator("[data-provider-retry-request]")).toContainText(en("accountAdmin.provider.retryRecover.preserve"));
  await expect(dialog.locator("[data-provider-retry-effect]")).toHaveText(en("accountAdmin.provider.retryEffect.preserve"));
  await field(dialog, "accountAdmin.provider.newPassword").fill(`${NEW_PASSWORD}!`);
  await expect(dialog.locator("[data-provider-retry-request]")).toHaveCount(0);
  await expect(retrySame).toHaveCount(0);
  await expect(attempt).toHaveCount(0);
  await field(dialog, "accountAdmin.provider.repeat").fill(`${NEW_PASSWORD}!`);
  await recoverSubmit.click();
  await expect(dialog).toHaveCount(0);
  let recovers = providerCalls(ops, "account.recover");
  expect(recovers.map(entry => entry.body.newPassword)).toEqual([NEW_PASSWORD, `${NEW_PASSWORD}!`]);
  expect(recovers[1]!.key).not.toBe(recovers[0]!.key);

  // The controller forgot how an attempt ended: no retry of that request is offered; Cancel takes focus and re-reads the account.
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  ops.dropAnswers.add("account.recover");
  await recoverSubmit.click();
  await expect(attempt).toContainText(en("accountAdmin.provider.uncertain"));
  ops.override = call => (call.operation === "account.recover" && providerCalls(ops, "account.recover").length === 4
    ? publicError("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown") : null);
  await retrySame.click();
  await expect(attempt).toContainText(en("accountAdmin.provider.previousUnknown"));
  await expect(retrySame).toHaveCount(0);
  await expect(recoverSubmit).toBeDisabled();
  const cancel = dialog.getByRole("button", { name: en("common.cancel"), exact: true });
  await expect(cancel).toBeFocused();
  recovers = providerCalls(ops, "account.recover");
  expect(recovers[3]!.key).toBe(recovers[2]!.key);
  expect(recovers[3]!.body).toEqual(recovers[2]!.body);
  ops.override = null;
  const reads = detailReads(ops, "human-reader");
  await cancel.click();
  await expect(dialog).toHaveCount(0);
  await expect(recoverButton(page)).toBeFocused();
  await expect.poll(() => detailReads(ops, "human-reader")).toBeGreaterThan(reads);
  await expect(notice(page)).toHaveCount(0);
  // Nothing was sent on its own.
  expect(providerCalls(ops, "account.recover")).toHaveLength(4);
  expect(fixture.errors).toEqual([]);
});

test("sign-in setup: a refusal closes the dialog and discards a pending answer, a change refused at release is reported only as saved, and leaving the page drops typed passwords", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const self = ops.accounts.get(SELF_ID)!;
  const denied = page.locator('[data-account-refusal="denied"]');
  const dialog = providerDialog(page);
  const enrollSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true });
  const readmit = async () => {
    ops.accounts.set(SELF_ID, self);
    await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await expect(savedBeforeLoss(page)).toHaveCount(0);
    await openHuman(page, "human-reader");
  };
  try {
    await expect(rows(page)).toHaveCount(20);
    await openHuman(page, "human-reader");

    // A read is pending, then an enrollment is sent and held; the read's refusal closes the dialog and its typed password.
    const lists = () => fixture.requests.filter(request => request.path === LIST_PATH).length;
    const listed = lists();
    fixture.holds.add(LIST_PATH);
    await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    await expect.poll(lists).toBe(listed + 1);
    ops.override = call => (call.operation === "account.enroll" ? "hold" : null);
    await enrollButton(page).click();
    await fillEnrollment(dialog, { email: "ada@example.test", name: "Ada", password: PASSWORD });
    const sentInputs = await holdSecretInputs(dialog, "accountAdmin.provider.password");
    await enrollSubmit.click();
    await expect.poll(() => providerCalls(ops, "account.enroll").length).toBe(1);
    fixture.holds.delete(LIST_PATH);
    await fixture.releaseHeld(LIST_PATH, forbidden());
    await expect(denied).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expectDetachedEmpty(sentInputs);
    await expect(accountsFocus(page)).toBeFocused();
    expect(await pageText(page)).not.toContain(PASSWORD.trim());

    // Restart and open a new dialog; the enrollment sent before the refusal answers late: it is never applied.
    ops.override = null;
    await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await openHuman(page, "human-reader");
    await enrollButton(page).click();
    await expect(field(dialog, "accountAdmin.provider.email")).toHaveValue("");
    await expect(field(dialog, "accountAdmin.provider.password")).toHaveValue("");
    await fixture.releaseHeld(ENROLL_PATH, { status: 200, json: { accountId: "human-reader", revision: "f".repeat(32) } });
    await expect(dialog).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    expect(ops.providerChanges).toHaveLength(0);

    // The enrollment commits; before its release another administrator takes this account's role: reported only as saved.
    await fillEnrollment(dialog, { email: "ada@example.test", name: "Ada", password: PASSWORD });
    const committedInputs = await holdSecretInputs(dialog, "accountAdmin.provider.password");
    ops.beforeRelease = () => { ops.beforeRelease = null; ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } }); };
    await enrollSubmit.click();
    await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
    await expect(savedBeforeLoss(page)).toHaveText(en("accountRoles.savedBeforeLoss"));
    await expect(accountsFocus(page)).toBeFocused();
    await expect(page.getByText("human-reader")).toHaveCount(0);
    await expect(page.getByText("ada@example.test")).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await expectDetachedEmpty(committedInputs);
    expect(ops.providerChanges.map(change => [change.operation, change.accountId])).toEqual([["account.enroll", "human-reader"]]);
    expect(await pageText(page)).not.toContain(PASSWORD.trim());

    // Leaving the page with typed passwords drops them with the dialog; coming back shows neither.
    await readmit();
    await recoverButton(page).click();
    await fillRecovery(dialog, NEW_PASSWORD);
    // The way back may load a new document, so the inputs cannot be held across it. A listener added after the dialog's
    // own records, as the page is hidden, whether each held input is detached and empty by then: booleans only.
    const leftInputs = await holdSecretInputs(dialog, "accountAdmin.provider.newPassword");
    await page.evaluate(({ key, nodes }) => {
      window.addEventListener("pagehide", () => {
        sessionStorage.setItem(key, JSON.stringify(nodes.map(node => [node!.isConnected, (node as HTMLInputElement).value === ""])));
      }, { once: true });
    }, { key: HIDE_PROBE, nodes: leftInputs });
    const address = page.url();
    await page.goto("about:blank");
    await page.goBack();
    await expect(page).toHaveURL(address);
    expect(await page.evaluate(key => {
      const seen = sessionStorage.getItem(key);
      sessionStorage.removeItem(key);
      return seen;
    }, HIDE_PROBE)).toBe(JSON.stringify([[false, true], [false, true]]));
    await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
    expect(providerCalls(ops, "account.recover")).toHaveLength(0);
    for (const entry of ops.calls) expect(entry).toMatchObject({ authorization: null, productToken: null });
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("provider passwords stay out of the serialized page while typing, after a reveal, a validation re-render and pagehide, and keep their typed value until dropped", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const secret = PASSWORD.trim();
  /** No secret text in the markup, and no `value` attribute on either password input: only their live values hold it. */
  const expectNoSerializedPassword = async (dialog: Locator, ...inputs: Locator[]) => {
    expect(await pageText(page)).not.toContain(secret);
    expect(await pageText(page)).not.toContain(secret.slice(0, 12));
    for (const input of inputs) expect(await input.getAttribute("value")).toBeNull();
    expect(await dialog.evaluate(element => element.outerHTML)).not.toContain(secret.slice(0, 12));
  };
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "human-reader");
  await enrollButton(page).click();
  const dialog = providerDialog(page);
  const password = field(dialog, "accountAdmin.provider.password");
  const repeat = field(dialog, "accountAdmin.provider.repeat");
  const reveal = dialog.getByRole("button", { name: en("accountAdmin.provider.reveal"), exact: true });
  const submit = dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true });
  await field(dialog, "accountAdmin.provider.email").fill("ada@example.test");
  await field(dialog, "accountAdmin.provider.name").fill("Ada");

  // Typing, key by key: every intermediate value stays the input's live value only.
  await password.pressSequentially(PASSWORD.slice(0, 14));
  await expect(password).toHaveValue(PASSWORD.slice(0, 14));
  expect(await pageText(page)).not.toContain(PASSWORD.slice(2, 14));
  await password.pressSequentially(PASSWORD.slice(14));
  await expect(password).toHaveValue(PASSWORD);
  await repeat.pressSequentially(secret);
  await expect(repeat).toHaveValue(secret);
  await expectNoSerializedPassword(dialog, password, repeat);

  // A validation re-render (the surrounding spaces differ) keeps both typed values and still writes neither into the markup.
  await submit.click();
  await expect(dialog.locator('[data-provider-problem="repeat"]')).toHaveText(en("accountAdmin.provider.problem.repeatMismatch"));
  await expect(repeat).toBeFocused();
  await expect(password).toHaveValue(PASSWORD);
  await expect(repeat).toHaveValue(secret);
  await expectNoSerializedPassword(dialog, password, repeat);

  // Revealing changes only the input type: the values stay, and the markup still holds no password.
  await reveal.click();
  await expect(password).toHaveAttribute("type", "text");
  await expect(repeat).toHaveAttribute("type", "text");
  await expect(password).toHaveValue(PASSWORD);
  await expectNoSerializedPassword(dialog, password, repeat);
  await repeat.fill(PASSWORD);
  await expect(dialog.locator("[data-provider-problem]")).toHaveCount(0);
  await expect(repeat).toHaveValue(PASSWORD);
  await expectNoSerializedPassword(dialog, password, repeat);
  await reveal.click();
  await expect(password).toHaveAttribute("type", "password");
  await expect(password).toHaveValue(PASSWORD);
  await expectNoSerializedPassword(dialog, password, repeat);

  // Hiding the page empties the live values before the dialog closes, so no detached node keeps them either.
  const nodes = [await password.elementHandle(), await repeat.elementHandle()];
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(dialog).toHaveCount(0);
  for (const node of nodes) expect(await node!.evaluate(element => (element as HTMLInputElement).value)).toBe("");
  await expect(enrollButton(page)).toBeFocused();
  expect(await pageText(page)).not.toContain(secret);
  expect(await persistedText(page)).not.toContain(secret);

  // A new dialog starts empty; closing it with typed passwords, by Cancel or by Escape, empties both detached inputs as well.
  for (const closeDialog of [
    () => dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click(),
    () => page.keyboard.press("Escape"),
  ]) {
    await enrollButton(page).click();
    await expect(password).toHaveValue("");
    await expect(repeat).toHaveValue("");
    await password.fill(PASSWORD);
    await repeat.fill(PASSWORD);
    await expect(repeat).toBeFocused();
    const closed = [await password.elementHandle(), await repeat.elementHandle()];
    await closeDialog();
    await expect(dialog).toHaveCount(0);
    for (const node of closed) {
      expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([false, ""]);
    }
    await expect(enrollButton(page)).toBeFocused();
  }
  expect(await pageText(page)).not.toContain(secret);
  expect(providerCalls(ops, "account.enroll")).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

test("sign-in setup and recovery keep long values inside the dialog at 320 and 390 px, with UTF-16 limits named in words", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const dialog = providerDialog(page);
  /** Neither the page nor the dialog scrolls sideways, and the dialog stays inside the viewport. */
  const expectContained = async (width: number) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  };
  // One unbroken address and name, and a password at the limit of 256 UTF-16 code units made of two-unit emoji.
  const email = `${"a".repeat(220)}@${"b".repeat(80)}.example.test`;
  const name = "N".repeat(400);
  const longest = "🔑".repeat(128);
  expect(longest.length).toBe(256);

  await page.setViewportSize({ width: 320, height: 640 });
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "human-reader");
  await enrollButton(page).click();
  const password = field(dialog, "accountAdmin.provider.password");
  const repeat = field(dialog, "accountAdmin.provider.repeat");
  await expect(dialog).toContainText(en("accountAdmin.provider.passwordHelp", { min: 12, max: 256 }));
  await field(dialog, "accountAdmin.provider.email").fill(email);
  // One unit over each limit is named as a limit in UTF-16 code units, and nothing is sent.
  await field(dialog, "accountAdmin.provider.name").fill("N".repeat(1025));
  await password.fill(`${longest}x`);
  await repeat.fill(`${longest}x`);
  await dialog.getByRole("button", { name: en("accountAdmin.provider.reveal"), exact: true }).click();
  await dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true }).click();
  await expect(dialog.locator('[data-provider-problem="name"]')).toHaveText(en("accountAdmin.provider.problem.nameLength", { max: 1024 }));
  await expect(dialog.locator('[data-provider-problem="password"]')).toHaveText(en("accountAdmin.provider.problem.passwordLong", { max: 256 }));
  await expectContained(320);
  expect(providerCalls(ops, "account.enroll")).toHaveLength(0);

  // At the limits the request goes; its answer is lost, and the exact request shown for the retry wraps inside the dialog.
  await field(dialog, "accountAdmin.provider.name").fill(name);
  await password.fill(longest);
  await repeat.fill(longest);
  await expect(dialog.locator("[data-provider-problem]")).toHaveCount(0);
  await expect(password).toHaveValue(longest);
  ops.dropAnswers.add("account.enroll");
  await dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.uncertain"));
  await expect(dialog.locator("[data-provider-retry-request]")).toContainText(email);
  await expect(dialog.locator("[data-provider-retry-effect]")).toHaveText(en("accountAdmin.provider.retryEffect.enroll"));
  await expectContained(320);
  expect(await pageText(page)).not.toContain(longest);
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const enrolls = providerCalls(ops, "account.enroll");
  expect(enrolls.map(entry => entry.body)).toEqual([0, 1].map(() => ({ accountId: "human-reader", email, name, password: longest })));
  expect(enrolls[1]!.key).toBe(enrolls[0]!.key);

  // Recovery at 390 px: a long password, revealed, with removal confirmed, and the destructive late-retry effect in words.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: en("accountAdmin.back"), exact: true }).click();
  await openHuman(page, "user-01");
  await recoverButton(page).click();
  await field(dialog, "accountAdmin.provider.newPassword").fill(longest);
  await repeat.fill(longest);
  await dialog.getByRole("button", { name: en("accountAdmin.provider.reveal"), exact: true }).click();
  await dialog.getByRole("radio", { name: en("accountAdmin.provider.factors.reset") }).check();
  await field(dialog, "accountAdmin.provider.resetConfirm").fill("user-01");
  // Choosing removal shows its warning as an alert of its own, before anything is sent.
  const removalWarning = dialog.locator("[data-provider-reset]").getByRole("alert");
  await expect(removalWarning).toHaveText(en("accountAdmin.provider.resetWarning"));
  await expect(dialog.getByRole("alert")).toHaveCount(1);
  await expectContained(390);
  ops.dropAnswers.add("account.recover");
  await dialog.getByRole("button", { name: en("accountAdmin.provider.resetSubmit"), exact: true }).click();
  // The unknown outcome is a second alert; the removal warning stays, and nothing else is announced.
  const unknownOutcome = dialog.getByRole("alert").filter({ hasText: en("accountAdmin.provider.uncertain") });
  await expect(unknownOutcome).toHaveCount(1);
  await expect(unknownOutcome).toContainText(en("accountAdmin.provider.uncertain"));
  await expect(unknownOutcome).not.toContainText(en("accountAdmin.provider.resetWarning"));
  await expect(removalWarning).toHaveText(en("accountAdmin.provider.resetWarning"));
  await expect(dialog.getByRole("alert")).toHaveCount(2);
  await expect(dialog.locator("[data-provider-retry-request]")).toContainText(en("accountAdmin.provider.retryRecover.reset"));
  await expect(dialog.locator("[data-provider-retry-effect]")).toHaveText(en("accountAdmin.provider.retryEffect.reset"));
  await expectContained(390);
  expect(await pageText(page)).not.toContain(longest);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(recoverButton(page)).toBeFocused();
  expect(fixture.errors).toEqual([]);
});

test("subject_conflict names sign-in history, a revoked sign-in included, for a setup, and a changed sign-in for a recovery", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const dialog = providerDialog(page);
  // The server keeps every mapping, revoked ones included, and refuses before any effect.
  ops.override = call => (call.operation === "account.enroll" || call.operation === "account.recover"
    ? publicError("conflict", 409, "subject_conflict", "none", "not_started") : null);
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "human-reader");
  await enrollButton(page).click();
  await fillEnrollment(dialog, { email: "ada@example.test", name: "Ada", password: PASSWORD });
  await dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.error.subjectConflict"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame") })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(enrollButton(page)).toBeFocused();

  await openHuman(page, "user-01");
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  await dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.error.subjectChanged"));
  await expect(dialog.getByRole("alert")).not.toContainText(en("accountAdmin.provider.error.subjectConflict"));
  await page.keyboard.press("Escape");
  await expect(recoverButton(page)).toBeFocused();
  ops.override = null;
  expect(ops.providerChanges).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});
