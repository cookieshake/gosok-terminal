// Clipboard write for the terminal pane.
//
// The async Clipboard API (`navigator.clipboard.writeText`) only exists in a
// secure context (HTTPS or localhost). On a plain-HTTP LAN URL
// (`http://192.168.x.x:18435`) it is undefined, so OSC 52 writes from apps
// running in the PTY (Claude Code copy-on-select, opencode copy, tmux
// clipboard=osc52, vim `:set clipboard=osc52`) would silently fail.
//
// `document.execCommand('copy')` is the long-standing fallback: it works on
// any origin (no secure-context requirement) as long as a selection is owned
// by the document. We synthesise that selection on a hidden textarea and copy
// from there. The API is technically deprecated but Chromium, Gecko and
// WebKit still implement it and there is no plan to remove it.

type WriteStrategy = 'async-api' | 'exec-command';

interface ClipboardBackend {
  readonly strategy: WriteStrategy;
  write(text: string): Promise<void>;
}

const asyncApi = (): ClipboardBackend | null => {
  const api = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!api?.writeText) return null;
  return {
    strategy: 'async-api',
    async write(text) {
      await api.writeText(text);
    },
  };
};

const execCommand = (): ClipboardBackend => ({
  strategy: 'exec-command',
  async write(text) {
    if (typeof document === 'undefined') {
      throw new Error('document is unavailable');
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    // Keep the element off-screen but still part of the layout so that focus()
    // works in environments (older iOS Safari) that ignore elements with
    // position:fixed + opacity:0.
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.width = '1px';
    ta.style.height = '1px';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    const prevActive = document.activeElement as HTMLElement | null;
    const prevSelection = prevActive && 'selectionStart' in prevActive
      ? {
          start: (prevActive as HTMLTextAreaElement).selectionStart,
          end: (prevActive as HTMLTextAreaElement).selectionEnd,
        }
      : null;
    try {
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      if (!ok) throw new Error('execCommand("copy") returned false');
    } finally {
      if (prevActive && prevSelection) {
        try {
          prevActive.focus({ preventScroll: true });
          (prevActive as HTMLTextAreaElement).setSelectionRange(prevSelection.start, prevSelection.end);
        } catch {
          /* restore is best-effort */
        }
      }
      ta.remove();
    }
  },
});

/**
 * Writes `text` to the user's clipboard, preferring the async Clipboard API
 * (secure context, no transient user activation required) and falling back to
 * `document.execCommand('copy')` on plain-HTTP origins where the async API is
 * unavailable. Returns the strategy that actually performed the write so
 * callers (and tests) can verify the fallback fired.
 */
export async function writeToClipboard(text: string): Promise<WriteStrategy> {
  const primary = asyncApi();
  if (primary) {
    try {
      await primary.write(text);
      return primary.strategy;
    } catch (err) {
      console.warn('[clipboard] navigator.clipboard.writeText failed, falling back to execCommand', err);
    }
  }
  const fb = execCommand();
  await fb.write(text);
  return fb.strategy;
}

/**
 * Decode an OSC 52 clipboard payload (`<pc>;<base64>`) into the underlying
 * UTF-8 string. Exported so the OSC 52 handler can be unit-tested without a
 * live `Terminal` instance. Returns `null` for the read-request form (`?`)
 * and throws on malformed input so the caller can decide whether to ignore.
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
  return new TextDecoder().decode(bytes);
}
