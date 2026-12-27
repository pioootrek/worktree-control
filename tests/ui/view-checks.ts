import type { Locator, Page } from "@playwright/test";

/** Everything the browser keeps beyond the page: storages, databases, caches, cookies, the address and the history state. */
export const keptByBrowser = (page: Page): Promise<string> => page.evaluate(async () => {
  const done = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  const stored: unknown[] = [];
  for (const { name } of await indexedDB.databases()) {
    const database = await done(indexedDB.open(name!));
    for (const store of database.objectStoreNames) stored.push(name, store, await done(database.transaction(store).objectStore(store).getAll()), await done(database.transaction(store).objectStore(store).getAllKeys()));
    database.close();
  }
  // A page over plain HTTP has no Cache Storage.
  if ("caches" in window) for (const cache of await caches.keys()) for (const request of await (await caches.open(cache)).keys()) stored.push(request.url, await (await caches.match(request))?.text());
  const entries = [localStorage, sessionStorage].map(store => Object.keys(store).map(key => [key, store.getItem(key)]));
  return JSON.stringify([entries, stored, location.href, history.state, document.title, document.cookie, window.name]);
});

/** Controls without a name, references without a target and repeated IDs in `view` and in every open menu or dialog. The repository has no axe. */
export const accessibilityFaults = (view: Locator): Promise<string[]> => view.evaluate(root => {
  const wrong: string[] = [];
  const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id);
  for (const id of ids) if (ids.indexOf(id) !== ids.lastIndexOf(id)) wrong.push(`duplicate id ${id}`);
  const controls = "button, input:not([type=file]), textarea, [role=checkbox], [role=combobox], [role=menuitem], [role=tab]";
  const places = [root, ...document.querySelectorAll("[role=menu], [role=dialog], [role=alertdialog]")];
  for (const element of places.flatMap(place => [...place.querySelectorAll<HTMLElement>(`${controls}, [aria-labelledby]`)])) {
    // Radix's copy of a checkbox for the form's data: neither read out nor reached.
    if (element.matches('input[aria-hidden="true"][tabindex="-1"]')) continue;
    const labels = (element as HTMLInputElement).labels;
    const labelled = element.getAttribute("aria-labelledby")?.split(/\s+/).map(id => { const target = document.getElementById(id); return target?.getAttribute("aria-label") ?? target?.textContent ?? ""; }).join(" ");
    const name = labelled ?? element.getAttribute("aria-label") ?? (labels?.length ? labels[0]!.textContent : element.textContent);
    if (!name?.trim()) wrong.push(`unnamed ${element.outerHTML.slice(0, 120)}`);
    for (const attribute of ["aria-describedby", "aria-labelledby"]) {
      for (const id of (element.getAttribute(attribute) ?? "").split(/\s+/).filter(Boolean)) if (!document.getElementById(id)) wrong.push(`${attribute} without target on ${element.outerHTML.slice(0, 120)}`);
    }
  }
  return wrong;
});
