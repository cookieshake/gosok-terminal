// Clipboard write for the terminal pane.
//
// The async Clipboard API (`navigator.clipboard.writeText`) only exists in a
// secure context (HTTPS or localhost) and additionally requires a transient
// user activation in most browsers. OSC 52 sequences arrive on the
// WebSocket/terminal-output path asynchronously, with no user activation in
// scope. `document.execCommand('copy')` works without secure context but
// likewise requires user activation, which the async path cannot satisfy.
//
// Strategy chain, attempted in order:
//   1. `navigator.clipboard.writeText` — secure context, no user activation needed.
//   2. `document.execCommand('copy')`  — any origin, but needs user activation.
//      On the async OSC 52 path this typically returns false (no transient
//      activation), but it's the cheapest test before going to the UI.
//   3. Manual-copy UI prompt — TerminalPane renders a small "Click to copy"
//      affordance. The click handler runs the browser APIs inside a transient
//      user-activation context, which makes them succeed even on plain HTTP.
//
// Note: there is no backend native-clipboard strategy here. The previous
// implementation spawned `pbcopy` / `wl-copy` / `xclip` / `clip.exe` on the
// server host, but that writes to the *server's* clipboard, not the user's
// browser clipboard — a "false success" that the user could not observe.
// The product target is the browser's clipboard, so the backend fallback is
// gone and we escalate to the user-facing manual-copy prompt instead.
//
// Each OSC 52 dispatch is tagged with the originating pane's `paneId`
// (a Symbol unique to that TerminalPane). The manual-copy escalation
// dispatches to *only the handler registered under that paneId*, so a
// stale request from a tab the user has since deactivated never surfaces
// on the new active tab's UI.
//
// All writes go through a single global partial-coalesce FIFO: the most
// recent write supersedes earlier pending ones, but an in-flight write
// runs to completion. Terminal output itself is never awaited; the queue
// dispatches asynchronously.

type WriteStrategy = 'async-api' | 'exec-command' | 'unsupported';

const MAX_PAYLOAD_BYTES = 64 * 1024;

interface ClipboardBackend {
  readonly strategy: WriteStrategy;
  write(text: string): Promise<void>;
}

// --- Per-pane handler registry + queued manual escalation -----------------

interface PendingManualRequest {
  paneId: symbol;
  /** Generation at the time the request was queued. If a later escalation
   * sees that the registered handler's generation no longer matches this
   * value (because the pane has been deactivated and remounted), the
   * request is dropped without dispatching. */
  generation: number;
  text: string;
}
let pendingManualRequest: PendingManualRequest | null = null;

interface PaneHandler {
  paneId: symbol;
  /** Per-pane mount lifecycle counter, bumped on each cleanup. An OSC 52
   * escalation drops the request when the captured generation no longer
   * matches the current one — this prevents a stale in-flight async
   * dispatch from re-surfacing a prompt on a pane that has since been
   * deactivated and re-mounted. */
  generation: number;
  onManualCopy: (text: string) => void;
}
const paneHandlers: PaneHandler[] = [];

/**
 * Register a UI hook for a specific pane + lifecycle generation. The pane's
 * TerminalPane generates a stable `paneId` (a `Symbol`) and a monotonic
 * `generation` counter at mount time and passes both here. OSC 52
 * escalations dispatch to the handler whose `(paneId, generation)` matches
 * the originating request, never to a different pane or a stale mount.
 *
 * On mount with a pending request already stashed for *this* paneId AND
 * the same generation, the handler is fired immediately. Pending requests
 * for *other* panes are ignored. Pending requests whose generation no
 * longer matches the handler's generation (e.g. the pane was remounted)
 * are dropped — a stale prompt from a previous mount must not reappear.
 */
export function setManualCopyHandler(
  paneId: symbol,
  generation: number,
  handler: ((text: string) => void) | null,
): void {
  // Idempotent: remove any previous registration for this paneId so a
  // double-mount doesn't leak. (We don't key on generation because
  // cleanup always re-registers with a fresh generation.)
  const existingIdx = paneHandlers.findIndex((h) => h.paneId === paneId);
  if (existingIdx >= 0) paneHandlers.splice(existingIdx, 1);
  if (!handler) return;
  paneHandlers.push({ paneId, generation, onManualCopy: handler });
  // Late-mount surface: if a stashed request is owned by *this* pane
  // AND the generation matches, fire its handler right away. A
  // generation mismatch means the request belongs to a previous mount
  // and must be dropped.
  if (pendingManualRequest
      && pendingManualRequest.paneId === paneId
      && pendingManualRequest.generation === generation) {
    const text = pendingManualRequest.text;
    pendingManualRequest = null;
    try { handler(text); } catch { /* UI handler errors are non-fatal */ }
  }
}

/**
 * Tear down a pane's manual-copy registration AND invalidate any pending
 * manual-copy request owned by that pane. Returns the generation that was
 * installed (callers use this to compare against their captured generation
 * and reject stale async results).
 */
export function clearManualCopyHandler(paneId: symbol): void {
  const idx = paneHandlers.findIndex((h) => h.paneId === paneId);
  if (idx >= 0) paneHandlers.splice(idx, 1);
  if (pendingManualRequest && pendingManualRequest.paneId === paneId) {
    pendingManualRequest = null;
  }
}

// --- Queue state (single global FIFO shared across panes) -----------------

let pendingText: string | null = null;
let pendingPaneId: symbol | null = null;
let pendingGeneration: number | null = null;
let pendingResolvers: Array<(r: Osc52WriteResult) => void> = [];
let inFlight: Promise<void> = Promise.resolve();

// --- Backend strategies -----------------------------------------------------

const asyncApi = (): ClipboardBackend | null => {
  if (typeof navigator === 'undefined') return null;
  const api = navigator.clipboard;
  if (!api?.writeText) return null;
  return {
    strategy: 'async-api',
    async write(text) {
      await api.writeText(text);
    },
  };
};

const execCommandBackend = (): ClipboardBackend | null => {
  if (typeof document === 'undefined') return null;
  return {
    strategy: 'exec-command',
    async write(text) {
      const prevActive = document.activeElement;

      // HIGH 2: if xterm's helper textarea is currently focused, the user
      // is almost certainly mid-IME-composition (Korean, Japanese, Chinese).
      // Stealing focus — even briefly, even with `preventScroll: true` —
      // would `blur()` the helper textarea and tear the composition in
      // half. Skip the auto `execCommand` path entirely and escalate to
      // the manual-copy UI prompt instead.
      if (isXtermTextarea(prevActive)) {
        throw new Error('xterm helper textarea is focused; auto execCommand would interrupt IME');
      }

      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.width = '1px';
      ta.style.height = '1px';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);

      const prevActiveEl = isInputLike(prevActive) ? (prevActive as HTMLTextAreaElement | HTMLInputElement) : null;
      const prevSelection = prevActiveEl
        ? { start: prevActiveEl.selectionStart ?? 0, end: prevActiveEl.selectionEnd ?? 0 }
        : null;
      const prevRange = snapshotRange();
      const wasSelectionCollapsed = prevRange ? isSelectionCollapsed(prevRange) : true;

      try {
        ta.focus({ preventScroll: true });
        ta.select();
        ta.setSelectionRange(0, text.length);
        const ok = document.execCommand('copy');
        if (!ok) throw new Error('execCommand("copy") returned false');
      } finally {
        try {
          if (prevActive && typeof (prevActive as HTMLElement).focus === 'function') {
            (prevActive as HTMLElement).focus({ preventScroll: true });
            if (prevActiveEl && prevSelection) {
              try {
                prevActiveEl.setSelectionRange(prevSelection.start, prevSelection.end);
              } catch {
                /* setSelectionRange throws on non-text input — best-effort */
              }
            } else if (prevRange) {
              restoreRange(prevRange, wasSelectionCollapsed);
            }
          }
        } catch {
          /* restore is best-effort */
        }
        ta.remove();
      }
    },
  };
};

// --- Decoder ---------------------------------------------------------------

/**
 * Decode an OSC 52 clipboard payload (`<pc>;<base64>`) into the underlying
 * UTF-8 string. The decoder runs in `fatal` mode so an invalid byte
 * sequence throws rather than silently substituting U+FFFD — that would let a
 * buggy TUI emit mojibake into the user's clipboard, where they'd only
 * notice after pasting somewhere. Returns `null` for the OSC 52 read request
 * (`?`) so the caller knows not to honour it.
 */
export function decodeOsc52Payload(data: string): string | null {
  const sep = data.indexOf(';');
  if (sep < 0) {
    if (data === '?') return null;
    throw new Error(`OSC 52 payload missing ';' separator: ${JSON.stringify(data)}`);
  }
  const payload = data.slice(sep + 1);
  if (payload === '?') return null;
  const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
  // `fatal: true` makes the decoder throw a TypeError on invalid UTF-8
  // bytes instead of inserting U+FFFD, so a malformed payload can't pollute
  // the user's clipboard with replacement chars.
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Encode a plain string as base64 for the OSC 52 `<pc>;<b64>` payload.
 * Exported for symmetry / tests.
 */
export function encodeOsc52Payload(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// --- Public API -------------------------------------------------------------

interface Osc52WriteResult {
  strategy: WriteStrategy;
  /** True if the write was actually attempted; false if it was coalesced away
   *  or escalated to the manual-copy UI prompt. */
  dispatched: boolean;
  /** True when the write has been deferred to a manual-copy click prompt. The
   *  caller can use this to log "OSC 52: surfaced manual-copy prompt" rather
   *  than treating it as a successful automatic copy. */
  manualPrompt: boolean;
}

/**
 * Schedule a clipboard write tagged with the originating pane + its
 * lifecycle generation. Multiple calls within a short window are
 * trailing-coalesced: only the most recent text survives, and earlier
 * writes that haven't started yet are dropped. A write that's already
 * started runs to completion because aborting it would leak partially-
 * written bytes into the underlying tool's stdin.
 *
 * `generation` is captured at call time. If the drain completes after
 * the pane has been deactivated and remounted (newer generation), the
 * manual-copy escalation is dropped rather than surfaced on the new
 * mount — preventing stale prompts from reappearing.
 */
export function writeOsc52(paneId: symbol, generation: number, text: string): Promise<Osc52WriteResult> {
  if (text.length > MAX_PAYLOAD_BYTES) {
    return Promise.resolve({ strategy: 'unsupported', dispatched: false, manualPrompt: false });
  }
  pendingText = text;
  pendingPaneId = paneId;
  pendingGeneration = generation;
  const promise = new Promise<Osc52WriteResult>((resolve) => {
    pendingResolvers.push(resolve);
  });
  inFlight = inFlight.then(drain).catch(() => undefined);
  return promise;
}

async function drain(): Promise<void> {
  const text = pendingText;
  const paneId = pendingPaneId;
  const generation = pendingGeneration;
  const resolvers = pendingResolvers;
  pendingText = null;
  pendingPaneId = null;
  pendingGeneration = null;
  pendingResolvers = [];
  if (text === null || paneId === null || generation === null) {
    if (resolvers.length === 0) return;
    const r: Osc52WriteResult = { strategy: 'unsupported', dispatched: false, manualPrompt: false };
    for (const rv of resolvers) rv(r);
    return;
  }

  let result: Osc52WriteResult;
  const primary = asyncApi();
  if (primary) {
    try {
      await primary.write(text);
      result = { strategy: primary.strategy, dispatched: true, manualPrompt: false };
    } catch (err) {
      console.warn('[clipboard] navigator.clipboard.writeText failed, trying execCommand', err);
      result = await execCommandOrManualCopy(paneId, generation, text);
    }
  } else {
    result = await execCommandOrManualCopy(paneId, generation, text);
  }

  for (const rv of resolvers) rv(result);
}

async function execCommandOrManualCopy(paneId: symbol, generation: number, text: string): Promise<Osc52WriteResult> {
  const ec = execCommandBackend();
  if (ec) {
    try {
      await ec.write(text);
      return { strategy: ec.strategy, dispatched: true, manualPrompt: false };
    } catch (err) {
      console.warn('[clipboard] document.execCommand("copy") failed, surfacing manual-copy prompt', err);
    }
  }
  return escalateToManualCopy(paneId, generation, text);
}

function escalateToManualCopy(paneId: symbol, generation: number, text: string): Osc52WriteResult {
  // Validate that the registered handler for this paneId is still alive
  // AND its generation matches. If either fails, drop the request — a
  // stale in-flight dispatch must not resurface a prompt on a pane that
  // has since been deactivated or remounted.
  const target = paneHandlers.find((h) => h.paneId === paneId);
  if (!target || target.generation !== generation) {
    // No live handler for this pane/generation. Drop silently.
    return { strategy: 'unsupported', dispatched: false, manualPrompt: false };
  }

  // Stash the request tagged with its originating pane + generation so
  // late-mounts of the same pane + generation can surface it, while
  // different panes or remounts ignore it.
  pendingManualRequest = { paneId, generation, text };

  try { target.onManualCopy(text); } catch { /* UI handler errors are non-fatal */ }
  return { strategy: 'unsupported', dispatched: false, manualPrompt: true };
}

/**
 * Called by the UI after the user clicks the "Copy" or "Retry" button.
 * Tries the browser APIs in user-activation context (which makes both
 * succeed even on plain HTTP / Safari). Returns true if the write went
 * through. Any failure here means the platform genuinely cannot copy
 * programmatically; the UI should then offer a manual selection
 * fallback as a last resort.
 *
 * `paneId` is the originating pane. If a stashed request for a different
 * pane exists, it is left untouched — this click belongs to *this* pane
 * only.
 *
 * The `generation` parameter is informational; the function does not
 * reject mismatched generations because callers explicitly invoke it
 * from a click context where they hold the latest reference. It exists
 * so tests and callers can document intent.
 */
export async function completeManualCopy(paneId: symbol, text: string): Promise<boolean> {
  // Only honour the click if a stashed request for THIS pane matches.
  if (pendingManualRequest === null) {
    // The pending request was already cleared by some other path
    // (e.g. a newer OSC 52 supersede, or the pane was deactivated). We
    // still attempt the copy — the user clicked the button — but we
    // don't take ownership of a request owned by a different pane.
  } else if (pendingManualRequest.paneId === paneId) {
    text = pendingManualRequest.text;
    pendingManualRequest = null;
  } else {
    // Stashed request is for a different pane; do not consume it. The
    // click text is still attempted verbatim — the user clicked and
    // deserves the best-effort copy — but the other pane's request is
    // preserved.
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      console.warn('[clipboard] manual copy via async API failed', err);
    }
  }
  if (typeof document !== 'undefined') {
    const ec = execCommandBackend();
    if (ec) {
      try {
        await ec.write(text);
        return true;
      } catch (err) {
        console.warn('[clipboard] manual copy via execCommand failed', err);
      }
    }
  }
  return false;
}

/** Test-only: reset the queue. Production code should never call this. */
export function __resetClipboardQueueForTests(): void {
  pendingText = null;
  pendingPaneId = null;
  pendingGeneration = null;
  pendingResolvers = [];
  pendingManualRequest = null;
  paneHandlers.length = 0;
  inFlight = Promise.resolve();
}

/** Test-only: read the pending manual-copy request. */
export function __getPendingManualRequestForTests(): PendingManualRequest | null {
  return pendingManualRequest;
}

/** Test-only: dispatch to the registered handler for the given (paneId,
 * generation). Production code never calls this — it exists for tests that
 * want to assert handler isolation without standing up React. */
export function __dispatchManualCopyForTests(paneId: symbol, generation: number, text: string): void {
  const target = paneHandlers.find(
    (h) => h.paneId === paneId && h.generation === generation,
  );
  if (!target) return;
  try { target.onManualCopy(text); } catch { /* ignore */ }
}

// --- DOM helpers ------------------------------------------------------------

function isInputLike(el: Element | null): el is HTMLTextAreaElement | HTMLInputElement {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'TEXTAREA' || tag === 'INPUT' || (el as HTMLElement).isContentEditable === true;
}

/**
 * True for xterm.js's helper textarea, which we must not steal focus from
 * during an OSC 52 dispatch because doing so tears the IME composition
 * attached to it (Korean / Japanese / Chinese input). Used by the
 * execCommand backend to short-circuit to manual-copy when xterm's helper
 * is the active element.
 */
export function isXtermTextarea(el: Element | null): boolean {
  if (!el) return false;
  if (el.tagName !== 'TEXTAREA') return false;
  return el.classList.contains('xterm-helper-textarea');
}

interface RangeSnapshot {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
}

function snapshotRange(): RangeSnapshot | null {
  if (typeof window === 'undefined') return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  try {
    return {
      startContainer: range.startContainer,
      startOffset: range.startOffset,
      endContainer: range.endContainer,
      endOffset: range.endOffset,
    };
  } catch {
    return null;
  }
}

function isSelectionCollapsed(snap: RangeSnapshot): boolean {
  return (
    snap.startContainer === snap.endContainer &&
    snap.startOffset === snap.endOffset
  );
}

function restoreRange(snap: RangeSnapshot | null, collapsed: boolean): void {
  if (!snap || typeof window === 'undefined') return;
  const sel = window.getSelection();
  if (!sel) return;
  try {
    if (collapsed) {
      sel.removeAllRanges();
      const r = document.createRange();
      r.setStart(snap.startContainer, snap.startOffset);
      r.setEnd(snap.endContainer, snap.endOffset);
      r.collapse(true);
      sel.addRange(r);
    } else {
      const r = document.createRange();
      r.setStart(snap.startContainer, snap.startOffset);
      r.setEnd(snap.endContainer, snap.endOffset);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  } catch {
    /* restore is best-effort */
  }
}
