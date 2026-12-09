// The browser contracts of milestone 7. SPECS.md, section "Browser connections", part
// "2. Public interface", states them. #409 adds the port and the driver. #411 adds the
// mark of a browser adapter class, because startup step 2 checks for a worker URL.

const BROWSER_ADAPTERS = new WeakSet<object>();

/**
 * Marks an adapter class as a browser adapter. `@BrowserAdapter` of
 * `@zelkovajs/adapter-browser` calls it, beside `@DatabaseAdapter`. The core then knows
 * that the application needs a browser worker.
 */
export function markBrowserAdapter(target: object): void {
  BROWSER_ADAPTERS.add(target);
}

/** True for a class that `markBrowserAdapter` marked. */
export function isBrowserAdapter(target: object): boolean {
  return BROWSER_ADAPTERS.has(target);
}
