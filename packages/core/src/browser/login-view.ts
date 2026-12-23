import { writeLine } from '../contracts/index.js';
import type { Clock, LoginViewInput, LoginViewMessage, OutputLine, Timer } from '../contracts/index.js';
import type { LoginViewPage, StorageState } from '@zelkovajs/adapter-kit/contracts';

// The login view of a browser connection (#417). One view
// relays the screencast of one page on the worker to the console, and the input of the
// console to the page. It runs the session check after each navigation and at a fixed
// interval. When the check passes, it saves the session and ends. At the same interval, and
// before each save, it checks that the person can still use the view (#822).

/** The shortest time between two session checks of one login view. */
export const LOGIN_VIEW_CHECK_MS = 5_000;
/** The longest viewport of a login view. */
export const LOGIN_VIEW_MAX = { width: 1280, height: 720 } as const;
/** The smallest viewport of a login view. */
export const LOGIN_VIEW_MIN = { width: 320, height: 240 } as const;
/** The longest text of one `Input.insertText` call. */
export const LOGIN_VIEW_MAX_TEXT = 10_000;
/** The most reads of the history after one navigation, and the time between two reads (#906). */
const PAGE_READS = 40;
const PAGE_READ_MS = 50;

export type LoginViewResult = 'saved' | 'cancelled' | 'timeout' | 'error';
export type LoginViewState = { kind: 'saved' } | { kind: 'closed'; reason: Exclude<LoginViewResult, 'saved'> };
/** The URL and the history of the relayed page, or its scroll position (#885). */
export type LoginViewUpdate = Extract<LoginViewMessage, { type: 'page' | 'scroll' }>;
/** The answer to a `copy` event (#910). */
export type LoginViewCopied = Extract<LoginViewMessage, { type: 'copied' }>;

export interface LoginView {
  /** Each JPEG frame of the screen. A new listener gets the last frame at once, because a still page sends no new frame. */
  onFrame(listener: (jpeg: Buffer) => void): void;
  /** The end of the view. A listener after the end gets the end state at once. */
  onState(listener: (state: LoginViewState) => void): void;
  /** Each change of the URL, the history or the scroll position of the relayed page. A new listener gets the last ones at once. */
  onUpdate(listener: (update: LoginViewUpdate) => void): void;
  /** Sends one input event to the page. A `copy` event gives the selected text. After the end, it does nothing. */
  input(event: LoginViewInput): Promise<LoginViewCopied | undefined>;
  /** Closes the view and saves nothing. */
  close(): Promise<void>;
}

export interface LoginViewOptions {
  page: LoginViewPage;
  viewport: { width: number; height: number };
  /** `browser.loginViewTimeout`. */
  timeoutMs: number;
  /** True if the person can still use the view: a valid session, an active account and the right. */
  allowed(): Promise<boolean>;
  /** Saves the session as a login of the person. */
  save(state: StorageState): Promise<void>;
  /** Runs once at the end, after the context closes: the admin entry and the release of the lease. */
  finish(result: LoginViewResult): Promise<void>;
  connection: string;
  clock: Clock;
  out: OutputLine;
}

/** The size of a viewport, as whole pixels within the limits of a login view. */
export function loginViewport(viewport: { width: number; height: number }): { width: number; height: number } {
  const clamp = (value: number, min: number, max: number): number => (Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : max);
  return {
    width: clamp(viewport.width, LOGIN_VIEW_MIN.width, LOGIN_VIEW_MAX.width),
    height: clamp(viewport.height, LOGIN_VIEW_MIN.height, LOGIN_VIEW_MAX.height),
  };
}

const BUTTONS = ['left', 'middle', 'right'] as const;

/** The CDP calls of one input event (decision 0008, check 6). */
function cdpCalls(event: LoginViewInput): Array<[string, Record<string, unknown>]> {
  const modifiers = 'modifiers' in event ? event.modifiers : 0;
  switch (event.type) {
    case 'text':
      return [['Input.insertText', { text: event.text.slice(0, LOGIN_VIEW_MAX_TEXT) }]];
    case 'key': {
      const base = { key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, modifiers };
      const down = event.text !== '' ? { type: 'keyDown', ...base, text: event.text } : { type: 'rawKeyDown', ...base };
      return [['Input.dispatchKeyEvent', down], ['Input.dispatchKeyEvent', { type: 'keyUp', ...base }]];
    }
    case 'wheel':
      return [['Input.dispatchMouseEvent', { type: 'mouseWheel', x: event.x, y: event.y, deltaX: event.deltaX, deltaY: event.deltaY, modifiers }]];
    case 'scroll':
      // The core makes the script from two numbers. The console sends no script.
      return [['Runtime.evaluate', { expression: `window.scrollTo(${event.x}, ${event.y})` }]];
    case 'back':
    case 'forward':
    case 'copy':
      return [];
    default: {
      const move = event.type === 'mousemove';
      return [
        [
          'Input.dispatchMouseEvent',
          {
            type: move ? 'mouseMoved' : event.type === 'mousedown' ? 'mousePressed' : 'mouseReleased',
            x: event.x,
            y: event.y,
            modifiers,
            button: move ? ((event.buttons & 1) !== 0 ? 'left' : 'none') : (BUTTONS[event.button] ?? 'left'),
            buttons: event.buttons,
            clickCount: move ? 0 : Math.max(1, event.clickCount),
          },
        ],
      ];
    }
  }
}

/**
 * The script that reads the selected text of the page (#910). It follows the focus into
 * an open shadow root and a same-origin frame. A focused `input` or `textarea` gives the
 * selected part of its value. A password field gives no text, as in a normal browser.
 */
const READ_SELECTION = `(() => {
  let doc = document;
  let el = doc.activeElement;
  for (;;) {
    if (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    else if (el && el.tagName === 'IFRAME' && el.contentDocument) { doc = el.contentDocument; el = doc.activeElement; }
    else break;
  }
  if (el && el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password') return '';
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.selectionStart === 'number') {
    return String(el.value).slice(el.selectionStart, el.selectionEnd).slice(0, ${LOGIN_VIEW_MAX_TEXT});
  }
  return String(doc.getSelection() ?? '').slice(0, ${LOGIN_VIEW_MAX_TEXT});
})()`;

/** The part of the answer of `Page.getNavigationHistory` that the view reads. */
interface NavigationHistory {
  currentIndex?: number;
  entries?: Array<{ id: number; url: string }>;
}

/** The part of the answer of `Page.getLayoutMetrics` that the view reads. */
interface LayoutMetrics {
  cssContentSize?: { width: number; height: number };
  cssVisualViewport?: { pageX: number; pageY: number };
}

/**
 * Gives a function that runs `read` now, or once more after the run in progress. So the
 * last run reads the newest state of the page.
 */
function coalesce(read: () => Promise<void>): () => void {
  let running = false;
  let again = false;
  const run = (): void => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    void read()
      .catch(() => {})
      .finally(() => {
        running = false;
        if (again) {
          again = false;
          run();
        }
      });
  };
  return run;
}

/**
 * Starts the screencast of the page, and gives the login view. The view ends at a saved
 * session, at `close`, at the timeout, at an error of the save, or when the person can
 * no longer use the view.
 */
export async function startLoginView(options: LoginViewOptions): Promise<LoginView> {
  const { page, clock } = options;
  const frameListeners = new Set<(jpeg: Buffer) => void>();
  const stateListeners = new Set<(state: LoginViewState) => void>();
  const updateListeners = new Set<(update: LoginViewUpdate) => void>();
  /** The last update of each type, for a new listener. */
  const updates = new Map<LoginViewUpdate['type'], LoginViewUpdate>();
  let last: Buffer | null = null;
  let final: LoginViewState | null = null;
  let ending: Promise<void> | null = null;
  let checking = false;
  let lastCheck = 0;
  let tick: Timer | null = null;
  /** The input events go to the page one after the other, in the order of the console. */
  let inputs: Promise<void> = Promise.resolve();
  /** The save in progress. A cancel or a timeout waits for it, so its end states the real result. */
  let saving: Promise<void> = Promise.resolve();

  const end = (result: LoginViewResult): Promise<void> => {
    ending ??= (async () => {
      tick?.cancel();
      timeout.cancel();
      frameListeners.clear();
      updateListeners.clear();
      last = null;
      await page.close().catch(() => {});
      await options.finish(result).catch((error: unknown) => {
        writeLine(options.out, 'browser', 'error', 'The browser module did not end a login view cleanly.', {
          connection: options.connection,
          error: (error as Error).message,
        });
      });
      final = result === 'saved' ? { kind: 'saved' } : { kind: 'closed', reason: result };
      for (const listener of stateListeners) listener(final);
      stateListeners.clear();
    })();
    return ending;
  };

  /**
   * Ends the view with `error` if the person can no longer use it (#822). A check that
   * throws also ends the view.
   * @returns true if the view continues.
   */
  const permitted = async (): Promise<boolean> => {
    if (ending !== null) return false;
    const allowed = await options.allowed().catch(() => false);
    if (allowed) return ending === null;
    if (ending === null) writeLine(options.out, 'browser', 'warn', 'The person of a login view can no longer use it. The view ends.', { connection: options.connection });
    // A save in progress passed its own check, so the end waits for its result.
    await saving;
    await end('error');
    return false;
  };

  /** Runs the session check, unless one runs now or one ran in the last interval. */
  const check = async (): Promise<void> => {
    if (ending !== null || checking || clock.now().getTime() - lastCheck < LOGIN_VIEW_CHECK_MS) return;
    checking = true;
    lastCheck = clock.now().getTime();
    try {
      // A session check that throws, for example on a site that is down, changes nothing.
      // The next check tries again.
      const state = await page.loggedIn().catch((error: unknown) => {
        writeLine(options.out, 'browser', 'warn', 'A session check of a login view failed.', {
          connection: options.connection,
          error: (error as Error).message,
        });
        return null;
      });
      if (state === null || !(await permitted())) return;
      const saved = options.save(state);
      saving = saved.catch(() => {});
      try {
        await saved;
      } catch (error) {
        writeLine(options.out, 'browser', 'error', 'The login view did not save the session.', {
          connection: options.connection,
          error: (error as Error).message,
        });
        await end('error');
        return;
      }
      await end('saved');
    } finally {
      checking = false;
    }
  };

  const schedule = (): void => {
    tick = clock.setTimeout(() => {
      // The check of the person does not wait for the session check: a site can answer late.
      void check();
      void permitted().then((open) => {
        if (open) schedule();
      });
    }, LOGIN_VIEW_CHECK_MS);
  };

  /** Sends the update to each listener, if it differs from the last update of its type. */
  const publish = (update: LoginViewUpdate): void => {
    if (ending !== null || JSON.stringify(updates.get(update.type)) === JSON.stringify(update)) return;
    updates.set(update.type, update);
    for (const listener of updateListeners) listener(update);
  };

  /**
   * The history of the relayed page: the entries, and the index of the current entry. A
   * new page starts at `about:blank`, so the history leaves out each `about:blank` entry
   * before the first page of the site.
   */
  const history = async (): Promise<{ index: number; entries: Array<{ id: number; url: string }> }> => {
    const answer = (await page.send('Page.getNavigationHistory')) as NavigationHistory;
    const entries = answer.entries ?? [];
    const start = Math.max(0, entries.findIndex((entry) => entry.url !== 'about:blank'));
    return { index: (answer.currentIndex ?? -1) - start, entries: entries.slice(start) };
  };

  /** The URL and the history of the relayed page, or null before the first page of the site. */
  const pageUpdate = async (): Promise<LoginViewUpdate | null> => {
    const { index, entries } = await history();
    const entry = entries[index];
    return entry === undefined ? null : { type: 'page', url: entry.url, back: index > 0, forward: index < entries.length - 1 };
  };

  /**
   * Chromium can send the navigation event before its history shows the new entry. It can
   * also refuse the history for a moment with "Not attached to an active page" (#906). So
   * the view reads the history again until it changes, for at most `PAGE_READS` reads.
   */
  const readPage = coalesce(async () => {
    for (let read = 1; read <= PAGE_READS && ending === null; read++) {
      if (read > 1) await clock.sleep(PAGE_READ_MS);
      const update = await pageUpdate().catch(() => null);
      if (update !== null && JSON.stringify(update) !== JSON.stringify(updates.get('page'))) {
        publish(update);
        return;
      }
    }
  });

  const readScroll = coalesce(async () => {
    const { cssContentSize: size, cssVisualViewport: view } = (await page.send('Page.getLayoutMetrics')) as LayoutMetrics;
    if (size === undefined || view === undefined) return;
    publish({ type: 'scroll', x: Math.round(view.pageX), y: Math.round(view.pageY), width: Math.round(size.width), height: Math.round(size.height) });
  });

  const timeout = clock.setTimeout(() => void saving.then(() => end('timeout')), options.timeoutMs);

  page.onFrame((frame) => {
    // Chromium sends the next frame only after the acknowledgement.
    page.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
    if (ending !== null) return;
    last = Buffer.from(frame.data, 'base64');
    for (const listener of frameListeners) listener(last);
    // A scroll, a new page and a change of the size of the page each give a new frame.
    readScroll();
  });
  page.onNavigate(() => {
    readPage();
    void check();
  });
  try {
    await page.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: options.viewport.width, maxHeight: options.viewport.height });
  } catch (error) {
    await end('error');
    throw error;
  }
  schedule();
  // The first navigation of the page was before the start of the view.
  readPage();

  return {
    onFrame(listener) {
      if (ending !== null) return;
      frameListeners.add(listener);
      if (last !== null) listener(last);
    },
    onState(listener) {
      if (final !== null) listener(final);
      else stateListeners.add(listener);
    },
    onUpdate(listener) {
      if (ending !== null) return;
      updateListeners.add(listener);
      for (const update of updates.values()) listener(update);
    },
    input(event) {
      const sent = inputs.then(async (): Promise<LoginViewCopied | undefined> => {
        if (event.type === 'copy') {
          // The core reads the selection only here, after a copy of the person. A failed read gives no text.
          if (ending !== null) return undefined;
          const answer = (await page.send('Runtime.evaluate', { expression: READ_SELECTION, returnByValue: true }).catch(() => null)) as {
            result?: { value?: unknown };
          } | null;
          const value = answer?.result?.value;
          return { type: 'copied', text: typeof value === 'string' ? value.slice(0, LOGIN_VIEW_MAX_TEXT) : '' };
        }
        if (event.type === 'back' || event.type === 'forward') {
          // The page moves only to an entry of its own history. The filter proxy still refuses each origin that the connection does not allow.
          const { index, entries } = await history();
          const entry = entries[index + (event.type === 'back' ? -1 : 1)];
          if (entry !== undefined && ending === null) await page.send('Page.navigateToHistoryEntry', { entryId: entry.id });
          return undefined;
        }
        for (const [method, params] of cdpCalls(event)) {
          if (ending !== null) return undefined;
          await page.send(method, params);
        }
        return undefined;
      });
      // A failed event does not stop the events after it.
      inputs = sent.then(
        () => {},
        () => {},
      );
      return sent;
    },
    async close() {
      await saving;
      return end('cancelled');
    },
  };
}
