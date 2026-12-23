import { Link, useNavigate } from '@tanstack/react-router';
import { ArrowLeftIcon, ArrowRightIcon, ClipboardPasteIcon, CopyIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';

import type { LoginViewInput, LoginViewMessage } from '../api.js';
import { loginViewSocketUrl } from '../client.js';
import { PageTitle } from '../components.js';
import { t } from '../messages.js';
import type { MessageKey } from '../messages.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Button } from '../ui/button.js';

// The login view of a browser connection (#417). The page
// draws each frame of the screen on a canvas, and takes the keys in a hidden textarea,
// because an input method composes text only in an editable element. Neither part
// needs a change of the Content-Security-Policy of the console. The core sends the URL, the
// history and the scroll position of the page, so the page shows a URL bar, Back, Forward
// and scrollbars (#885). The console sends no URL to the core. A paste sends the text of
// the clipboard, and a copy asks the core for the selected text of the page (#910). The
// view keeps neither text.

type Phase =
  | { kind: 'connecting' }
  | { kind: 'open'; width: number; height: number }
  | { kind: 'busy'; by: string }
  | { kind: 'closed'; reason: 'cancelled' | 'timeout' | 'error' };

/** The largest viewport of the login view. The core keeps each viewport within it. */
const MAX = { width: 1280, height: 720 };
const MIN = { width: 320, height: 240 };

/** The CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
function modifiers(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

type PageState = Extract<LoginViewMessage, { type: 'page' }>;
type ScrollState = Extract<LoginViewMessage, { type: 'scroll' }>;

/** The shortest thumb of a scrollbar, as a part of its track. */
const MIN_THUMB = 0.05;

/**
 * A scrollbar of the screen (#885). The thumb shows the scroll position of the page, and
 * a drag of the thumb scrolls the page. The bar is absent when the page fits the view.
 * Only the thumb takes the pointer, so a click or a wheel beside it still reaches the page.
 */
function ScrollBar(props: { axis: 'x' | 'y'; position: number; size: number; view: number; onScroll: (position: number) => void }) {
  const { axis, position, size, view, onScroll } = props;
  const track = useRef<HTMLDivElement>(null);
  /** The pointer position and the scroll position at the start of a drag. */
  const drag = useRef<{ pointer: number; position: number } | null>(null);
  const range = size - view;
  if (range <= 0) return null;
  const vertical = axis === 'y';
  const thumb = Math.max(view / size, MIN_THUMB);
  const offset = (Math.min(range, Math.max(0, position)) / range) * (1 - thumb);
  const pointerOf = (event: PointerEvent): number => (vertical ? event.clientY : event.clientX);
  return (
    <div ref={track} data-login-view-scrollbar={axis} className={vertical ? 'pointer-events-none absolute top-0 right-0 bottom-2 w-2' : 'pointer-events-none absolute right-2 bottom-0 left-0 h-2'}>
      <div
        className="pointer-events-auto absolute touch-none rounded-full bg-foreground/40 hover:bg-foreground/60"
        style={vertical ? { left: 0, right: 0, top: `${offset * 100}%`, height: `${thumb * 100}%` } : { top: 0, bottom: 0, left: `${offset * 100}%`, width: `${thumb * 100}%` }}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointer: pointerOf(event), position };
        }}
        onPointerMove={(event) => {
          const box = track.current?.getBoundingClientRect();
          if (drag.current === null || box === undefined) return;
          const length = (vertical ? box.height : box.width) * (1 - thumb);
          const next = drag.current.position + ((pointerOf(event) - drag.current.pointer) * range) / Math.max(1, length);
          onScroll(Math.round(Math.min(range, Math.max(0, next))));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      />
    </div>
  );
}

/** `/connections/<name>/login`: the screen of the site on the browser worker, for a login. */
export function LoginViewPage({ name }: { name: string }) {
  const navigate = useNavigate();
  // The effect reads the newest navigate through a ref, so a new navigate opens no second view.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const stage = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const composing = useRef(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'connecting' });
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<PageState | null>(null);
  const [scroll, setScroll] = useState<ScrollState | null>(null);
  /** The result of the last copy or paste, for the person. */
  const [clip, setClip] = useState<MessageKey | null>(null);
  /** The copies that wait for their `copied` answer, the oldest first. The core answers in order. */
  const copied = useRef<Array<(text: string) => void>>([]);

  useEffect(() => {
    const width = Math.min(MAX.width, Math.max(MIN.width, Math.floor(stage.current?.clientWidth ?? MAX.width)));
    const height = Math.min(MAX.height, Math.max(MIN.height, Math.round((width * 9) / 16)));
    const ws = new WebSocket(loginViewSocketUrl(name, { width, height }, window.location.href));
    ws.binaryType = 'arraybuffer';
    socket.current = ws;
    let ended = false;
    let drawn = Promise.resolve();
    const end = (next: Phase): void => {
      ended = true;
      setPhase(next);
    };
    ws.onmessage = (message: MessageEvent<string | ArrayBuffer>) => {
      if (typeof message.data !== 'string') {
        const frame = new Blob([message.data], { type: 'image/jpeg' });
        // The frames draw in their order, one after the other.
        drawn = drawn
          .then(async () => {
            const bitmap = await createImageBitmap(frame);
            screen.current?.getContext('2d')?.drawImage(bitmap, 0, 0);
            bitmap.close();
          })
          .catch(() => {});
        return;
      }
      const event = JSON.parse(message.data) as LoginViewMessage;
      if (event.type === 'ready') {
        // The size changes here, before the first frame, because a change of the size clears the canvas.
        if (screen.current !== null) {
          screen.current.width = event.width;
          screen.current.height = event.height;
        }
        setPhase({ kind: 'open', width: event.width, height: event.height });
        setPage(null);
        setScroll(null);
        keys.current?.focus();
      } else if (event.type === 'saved') {
        ended = true;
        void navigateRef.current({ to: '/connections/$name', params: { name }, search: { login: 'done' } });
      } else if (event.type === 'page') {
        setPage(event);
      } else if (event.type === 'scroll') {
        setScroll(event);
      } else if (event.type === 'copied') {
        copied.current.shift()?.(event.text);
      } else if (event.type === 'busy') {
        end({ kind: 'busy', by: event.by });
      } else {
        end({ kind: 'closed', reason: event.reason });
      }
    };
    ws.onclose = () => {
      // A copy in progress gets no answer, so it ends with no text.
      for (const resolve of copied.current.splice(0)) resolve('');
      if (!ended) end({ kind: 'closed', reason: 'error' });
    };
    // The wheel listener is not passive, so the page itself does not scroll.
    const canvas = screen.current;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      send({ type: 'wheel', ...at(event), deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifiers(event) });
    };
    canvas?.addEventListener('wheel', onWheel, { passive: false });
    // Ctrl+V or Cmd+V goes to the site also when the focus is on the URL bar or a button of the view.
    const onPaste = (event: ClipboardEvent): void => {
      event.preventDefault();
      paste(event.clipboardData?.getData('text/plain') ?? '');
    };
    document.addEventListener('paste', onPaste);
    return () => {
      // A person who leaves the page closes the view. The core then saves nothing.
      ended = true;
      canvas?.removeEventListener('wheel', onWheel);
      document.removeEventListener('paste', onPaste);
      ws.close();
      socket.current = null;
    };
  }, [name, attempt]);

  const send = (event: LoginViewInput): void => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  };

  /** Sends the text to the focused field of the site. The keys then go to the page again. */
  const paste = (text: string): void => {
    if (text !== '') send({ type: 'text', text });
    keys.current?.focus();
  };

  /**
   * Asks the core for the selected text of the page. The `copied` answer goes to the
   * clipboard. The write starts here, in the click or the key of the person, because
   * Safari allows a write of the clipboard only during that event.
   */
  const copy = (): void => {
    setClip(null);
    const text = new Promise<string>((resolve) => {
      copied.current.push(resolve);
    });
    send({ type: 'copy' });
    keys.current?.focus();
    const blob = text.then((value) => {
      if (value === '') throw new Error('The page gave no text.');
      return new Blob([value], { type: 'text/plain' });
    });
    navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).then(
      () => setClip('loginView.copyDone'),
      () => void text.then((value) => setClip(value === '' ? 'loginView.copyEmpty' : 'loginView.copyFailed')),
    );
  };

  /** The Paste button. If the browser refuses the read of the clipboard, the person uses the keys. */
  const pasteButton = (): void => {
    setClip(null);
    navigator.clipboard.readText().then(paste, () => {
      setClip('loginView.pasteRefused');
      keys.current?.focus();
    });
  };

  /** The point of a mouse event in the pixels of the viewport. */
  const at = (event: { clientX: number; clientY: number }): { x: number; y: number } => {
    const canvas = screen.current;
    if (canvas === null) return { x: 0, y: 0 };
    const box = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - box.left) * canvas.width) / Math.max(1, box.width),
      y: ((event.clientY - box.top) * canvas.height) / Math.max(1, box.height),
    };
  };

  const mouse = (type: 'mousedown' | 'mouseup' | 'mousemove') => (event: MouseEvent<HTMLCanvasElement>) => {
    if (type === 'mousedown') {
      event.preventDefault();
      keys.current?.focus();
    }
    send({ type, ...at(event), button: event.button, buttons: event.buttons, clickCount: event.detail, modifiers: modifiers(event) });
  };

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // During an input method composition, the view sends no key. compositionend sends the text.
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    // Ctrl+V or Cmd+V: the paste handler sends the text of the clipboard.
    // The code of the key, too, so a different keyboard layout, for example Russian, works.
    const letter = (char: string): boolean => event.key.toLowerCase() === char || event.code === `Key${char.toUpperCase()}`;
    if ((event.ctrlKey || event.metaKey) && letter('v')) return;
    event.preventDefault();
    // Ctrl+C or Cmd+C copies the selected text of the page, not the text of the textarea.
    if ((event.ctrlKey || event.metaKey) && !event.altKey && letter('c')) {
      copy();
      return;
    }
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
    const text = event.key === 'Enter' ? '\r' : plain && event.key.length === 1 ? event.key : '';
    send({ type: 'key', key: event.key, code: event.code, keyCode: event.keyCode, text, modifiers: modifiers(event) });
  };

  /** Moves the page in its history. The keys then go to the page again. */
  const go = (type: 'back' | 'forward'): void => {
    send({ type });
    keys.current?.focus();
  };

  const close = (): void => {
    socket.current?.close();
    void navigate({ to: '/connections/$name', params: { name } });
  };

  const notice: MessageKey | null =
    phase.kind === 'busy' ? 'loginView.busy' : phase.kind === 'closed' ? (`loginView.closed.${phase.reason}` as MessageKey) : null;
  return (
    <>
      <PageTitle>{t('loginView.title', { name })}</PageTitle>
      <p className="mb-2 text-sm text-muted-foreground">{t('loginView.help')}</p>
      {phase.kind === 'connecting' && <p className="mb-2 text-sm">{t('loginView.connecting')}</p>}
      {phase.kind === 'open' && (
        <p className="mb-2 text-sm text-muted-foreground" data-login-view-size>
          {t('loginView.size', { width: phase.width, height: phase.height })}
        </p>
      )}
      {notice !== null && (
        <Alert variant={phase.kind === 'closed' && phase.reason === 'error' ? 'destructive' : 'default'} className="my-4" data-login-view-notice={phase.kind}>
          <AlertDescription>
            <p>{t(notice, { by: phase.kind === 'busy' ? phase.by : '' })}</p>
          </AlertDescription>
        </Alert>
      )}
      {phase.kind === 'open' && (
        <div className="mb-2 flex w-full max-w-[1280px] items-center gap-2">
          <Button type="button" variant="outline" size="icon-sm" aria-label={t('loginView.backPage')} disabled={page?.back !== true} onClick={() => go('back')}>
            <ArrowLeftIcon />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={t('loginView.forwardPage')}
            disabled={page?.forward !== true}
            onClick={() => go('forward')}
          >
            <ArrowRightIcon />
          </Button>
          <input
            readOnly
            aria-label={t('loginView.url')}
            value={page?.url ?? ''}
            className="h-8 min-w-0 flex-1 rounded-md border bg-muted px-2 font-mono text-sm text-muted-foreground"
          />
          <Button type="button" variant="outline" size="sm" onClick={copy}>
            <CopyIcon />
            {t('loginView.copy')}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={pasteButton}>
            <ClipboardPasteIcon />
            {t('loginView.paste')}
          </Button>
        </div>
      )}
      {phase.kind === 'open' && clip !== null && (
        <p className="mb-2 text-sm text-muted-foreground" role="status" data-login-view-clip>
          {t(clip)}
        </p>
      )}
      <div ref={stage} className="relative mb-4 w-full max-w-[1280px]">
        <div className="relative w-fit max-w-full">
          <canvas
            ref={screen}
            aria-label={t('loginView.screen', { name })}
            className={phase.kind === 'open' ? 'block h-auto max-w-full touch-none border' : 'hidden'}
            onMouseDown={mouse('mousedown')}
            onMouseUp={mouse('mouseup')}
            onMouseMove={mouse('mousemove')}
            onContextMenu={(event) => event.preventDefault()}
          />
          {phase.kind === 'open' && scroll !== null && (
            <>
              <ScrollBar axis="y" position={scroll.y} size={scroll.height} view={phase.height} onScroll={(y) => send({ type: 'scroll', x: scroll.x, y })} />
              <ScrollBar axis="x" position={scroll.x} size={scroll.width} view={phase.width} onScroll={(x) => send({ type: 'scroll', x, y: scroll.y })} />
            </>
          )}
        </div>
        <textarea
          ref={keys}
          aria-label={t('loginView.keys', { name })}
          autoComplete="off"
          spellCheck={false}
          className="absolute top-0 left-0 h-px w-px resize-none overflow-hidden border-0 p-0 opacity-0"
          onKeyDown={keyDown}
          onKeyUp={(event) => {
            if (!composing.current && !event.nativeEvent.isComposing) event.preventDefault();
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            event.currentTarget.value = '';
            if (event.data !== '') send({ type: 'text', text: event.data });
          }}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        {phase.kind === 'busy' || phase.kind === 'closed' ? (
          <Button
            type="button"
            onClick={() => {
              setPhase({ kind: 'connecting' });
              setAttempt((n) => n + 1);
            }}
          >
            {t('loginView.again')}
          </Button>
        ) : (
          <Button type="button" variant="outline" onClick={close}>
            {t('loginView.cancel')}
          </Button>
        )}
        <Link to="/connections/$name" params={{ name }} className="self-center text-sm underline-offset-4 hover:underline">
          {t('loginView.back')}
        </Link>
      </div>
    </>
  );
}
