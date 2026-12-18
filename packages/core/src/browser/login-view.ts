import { writeLine } from '../contracts/index.js';
import type { Clock, LoginViewInput, OutputLine, Timer } from '../contracts/index.js';
import type { LoginViewPage, StorageState } from '@zelkovajs/adapter-kit/contracts';

// The login view of SPECS.md, section "Browser connections", part 4 (#417). One view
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

export type LoginViewResult = 'saved' | 'cancelled' | 'timeout' | 'error';
export type LoginViewState = { kind: 'saved' } | { kind: 'closed'; reason: Exclude<LoginViewResult, 'saved'> };

export interface LoginView {
  /** Each JPEG frame of the screen. A new listener gets the last frame at once, because a still page sends no new frame. */
  onFrame(listener: (jpeg: Buffer) => void): void;
  /** The end of the view. A listener after the end gets the end state at once. */
  onState(listener: (state: LoginViewState) => void): void;
  /** Sends one input event to the page. After the end, it does nothing. */
  input(event: LoginViewInput): Promise<void>;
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
  const modifiers = event.type === 'text' ? 0 : event.modifiers;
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
 * Starts the screencast of the page, and gives the login view. The view ends at a saved
 * session, at `close`, at the timeout, at an error of the save, or when the person can
 * no longer use the view.
 */
export async function startLoginView(options: LoginViewOptions): Promise<LoginView> {
  const { page, clock } = options;
  const frameListeners = new Set<(jpeg: Buffer) => void>();
  const stateListeners = new Set<(state: LoginViewState) => void>();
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

  const timeout = clock.setTimeout(() => void saving.then(() => end('timeout')), options.timeoutMs);

  page.onFrame((frame) => {
    // Chromium sends the next frame only after the acknowledgement.
    page.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
    if (ending !== null) return;
    last = Buffer.from(frame.data, 'base64');
    for (const listener of frameListeners) listener(last);
  });
  page.onNavigate(() => void check());
  try {
    await page.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: options.viewport.width, maxHeight: options.viewport.height });
  } catch (error) {
    await end('error');
    throw error;
  }
  schedule();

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
    input(event) {
      const sent = inputs.then(async () => {
        for (const [method, params] of cdpCalls(event)) {
          if (ending !== null) return;
          await page.send(method, params);
        }
      });
      // A failed event does not stop the events after it.
      inputs = sent.catch(() => {});
      return sent;
    },
    async close() {
      await saving;
      return end('cancelled');
    },
  };
}
