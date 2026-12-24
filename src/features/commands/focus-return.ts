const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="select-content"]';

/** Whether a dialog, popover, menu or select list is on the page. */
export function overlayOpen(root: Pick<ParentNode, "querySelector"> = document): boolean {
  return root.querySelector(OVERLAYS) !== null;
}

export function focusIfVisible(element: HTMLElement | null) {
  if (element?.isConnected && element.checkVisibility({ checkVisibilityCSS: true })) element.focus();
}

/**
 * Brings focus back to `origin` when the dialogs a command opens have closed. A Radix dialog returns focus only to its
 * own trigger, and a dialog opened by a command has none. The watch ends with the first key or pointer press outside a
 * dialog, so it never touches a dialog the user opened another way.
 */
export function returnFocusAfterDialogs(origin: HTMLElement | null): () => void {
  if (!origin) return () => {};
  let dialogSeen = false;

  const settle = () => {
    if (!dialogSeen || overlayOpen()) return;
    dialogSeen = false;
    focusIfVisible(origin);
  };
  const observer = new MutationObserver(() => {
    if (overlayOpen()) dialogSeen = true;
    // After the closing dialog has moved focus itself, which Radix does in a timeout of its own.
    else if (dialogSeen) requestAnimationFrame(() => setTimeout(settle));
  });
  const stop = () => {
    observer.disconnect();
    window.removeEventListener("keydown", onUserAction, true);
    window.removeEventListener("pointerdown", onUserAction, true);
  };
  const onUserAction = () => { if (!dialogSeen) stop(); };

  observer.observe(document.body, { childList: true });
  window.addEventListener("keydown", onUserAction, true);
  window.addEventListener("pointerdown", onUserAction, true);
  return stop;
}
