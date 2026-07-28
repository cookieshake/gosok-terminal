import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { ArrowDown, Bug, ClipboardCopy, RefreshCw } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import { useKeyboardModifier } from '../hooks/useKeyboardModifier';
import { useMobileKeyboard } from '../hooks/useMobileKeyboard';
import { useKoreanIME } from '../hooks/useKoreanIME';
import { useTerminalSocket } from '../hooks/useTerminalSocket';
import { clearManualCopyHandler, completeManualCopy, decodeOsc52Payload, setManualCopyHandler, writeOsc52 } from '../lib/clipboard';
import { shouldApplyClickResult, shouldDispatchOsc52 } from './TerminalPane.lifecycle';
import { DEFAULT_TERMINAL_THEME_ID, getTerminalTheme, getTerminalThemeMeta } from '../lib/terminalThemes';
import { downloadDebugBundle } from '../lib/debug';

type Modifier = 'ctrl' | 'alt' | 'shift' | null;

interface TerminalPaneProps {
  wsUrl: string;
  tabId: string;
  fontSize?: number;
  fontFamily?: string;
  themeId?: string;
  visible?: boolean;
  /** ID of the currently-active terminal tab in ProjectView. The OSC 52
   *  clipboard hook is installed only when this equals `tabId` AND `visible`
   *  is true; inactive tabs perform zero clipboard work and never render a
   *  manual-copy prompt. */
  activeTabId?: string | null;
  onSendDataReady?: (fn: (data: string) => void) => void;
  onTitleChange?: (title: string) => void;
  onSelectModeReady?: (fn: () => void) => void;
  onPasteReady?: (fn: () => void) => void;
  activeModifier?: Modifier;
  onModifierUsed?: () => void;
}

const DEFAULT_FONT_FAMILY = 'MonoplexNerd, Menlo, Monaco, "Courier New", monospace';

export default function TerminalPane({
  wsUrl,
  tabId,
  fontSize = 14,
  fontFamily = DEFAULT_FONT_FAMILY,
  themeId = DEFAULT_TERMINAL_THEME_ID,
  visible,
  activeTabId,
  onSendDataReady,
  onTitleChange,
  onSelectModeReady,
  onPasteReady,
  activeModifier,
  onModifierUsed,
}: TerminalPaneProps) {
  // An OSC 52 hook is only meaningful on the active tab. ProjectView
  // always renders every pane it owns (with `visibility` toggled via CSS
  // + `pointerEvents`), so all panes stay mounted but only the active one
  // performs clipboard side effects and surfaces the manual-copy prompt.
  const isActive = visible === true && activeTabId === tabId;
  const themeMeta = getTerminalThemeMeta(themeId);
  const themeBg = themeMeta.theme.background ?? '#eff1f5';
  const themeFg = themeMeta.theme.foreground ?? '#4c4f69';
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sendResizeRef = useRef<(() => void) | null>(null);
  const sendDataRef = useRef<((data: string) => boolean) | null>(null);
  const reconnectFnRef = useRef<(() => void) | null>(null);
  const selectOverlayRef = useRef<HTMLPreElement>(null);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [connectionDead, setConnectionDead] = useState(false);
  const [socketReady, setSocketReady] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectText, setSelectText] = useState('');
  const [pasteMode, setPasteMode] = useState(false);
  const pasteTextareaRef = useRef<HTMLTextAreaElement>(null);
  // Manual-copy fallback. The shape encodes whether the prompt is open and,
  // if so, whether the last user click succeeded (`pending` only) or failed
  // (`preview` + the actual text, so the user can select-and-copy manually).
  //   - `null`                 → no prompt; do nothing.
  //   - `{ pending: text }`    → user has not clicked Copy yet. Show button.
  //   - `{ preview: text }`   → user clicked but both browser APIs failed.
  //                             Show selectable readonly text + failure hint.
  type ManualCopyState =
    | null
    | { kind: 'pending'; text: string }
    | { kind: 'preview'; text: string };
  const [manualCopyState, setManualCopyState] = useState<ManualCopyState>(null);
  const manualCopyButtonRef = useRef<HTMLButtonElement>(null);
  // Convenience setters used by the hook and the click handler. They
  // collapse into a single state setter so callers don't have to know the
  // discriminated-union shape.
  const showManualCopyPrompt = useCallback((text: string) => {
    setManualCopyState({ kind: 'pending', text });
  }, []);
  const showManualCopyPreview = useCallback((text: string) => {
    setManualCopyState({ kind: 'preview', text });
  }, []);
  const clearManualCopy = useCallback(() => setManualCopyState(null), []);

  // Stable per-pane identifier. Generated once at mount and reused for
  // every OSC 52 dispatch + manual-copy handler registration so that
  // escalations dispatch only to *this* pane's UI handler.
  const paneIdRef = useRef<symbol>(Symbol(`manual-copy-${tabId}`));
  // Lifecycle generation. Bumped on every mount/cleanup cycle of the
  // manual-copy effect so that an async OSC 52 dispatch completing *after*
  // the pane has been deactivated (and re-mounted on a later active
  // switch) cannot re-surface a stale prompt on the new mount.
  const generationRef = useRef(0);
  // Mutable ref that mirrors `isActive` so the xterm OSC 52 callback
  // (registered once at mount and never re-registered) reads the *current*
  // activation state on every invocation.
  const isActiveRef = useRef<boolean>(isActive);
  isActiveRef.current = isActive;
  // The generation *as registered with the clipboard module*. While the
  // pane is inactive the ref is null; on re-activation the manual-copy
  // effect sets it to the new generation. OSC 52 callbacks use this to
  // gate writeOsc52 calls to *currently-registered* generations only —
  // closing the small race where an OSC arrives between the reactivation
  // render and the next effect run.
  const registeredGenerationRef = useRef<number | null>(null);

  const scrollToBottom = useCallback(() => {
    terminalRef.current?.scrollToBottom();
  }, []);

  const [debugBusy, setDebugBusy] = useState(false);
  const handleDownloadDebug = useCallback(async () => {
    if (debugBusy) return;
    const terminal = terminalRef.current;
    if (!terminal) return;
    setDebugBusy(true);
    try {
      await downloadDebugBundle(tabId, terminal);
    } catch (err) {
      console.error('[terminal] debug bundle download failed', err);
    } finally {
      setDebugBusy(false);
    }
  }, [tabId, debugBusy]);

  // Clipboard API only works in secure contexts (HTTPS/localhost). On plain-
  // http LAN URLs navigator.clipboard is undefined; we then fall back to a
  // focused textarea overlay where the user does the OS native paste gesture.
  const handlePaste = useCallback(async () => {
    if (navigator.clipboard?.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          sendDataRef.current?.(text);
          return;
        }
      } catch (err) {
        console.warn('[terminal] clipboard.readText failed, falling back', err);
      }
    }
    setPasteMode(true);
    requestAnimationFrame(() => pasteTextareaRef.current?.focus());
  }, []);

  const handlePasteEvent = useCallback((e: ClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData('text');
    e.preventDefault();
    setPasteMode(false);
    if (text) sendDataRef.current?.(text);
  }, []);

  const toggleSelectMode = useCallback(() => {
    if (selectMode) {
      setSelectMode(false);
      return;
    }
    const terminal = terminalRef.current;
    if (!terminal) return;
    const buf = terminal.buffer.active;
    const lines: string[] = [];
    const maxLines = Math.min(buf.length, 5000);
    for (let i = 0; i < maxLines; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    setSelectText(lines.join('\n'));
    setSelectMode(true);
    requestAnimationFrame(() => {
      const el = selectOverlayRef.current;
      if (!el) return;
      el.scrollTop = buf.viewportY * fontSize * 1.2;
    });
  }, [fontSize, selectMode]);

  useEffect(() => {
    if (!visible) return;
    const fitAddon = fitAddonRef.current;
    if (!fitAddon) return;
    fitAddon.fit();
    sendResizeRef.current?.();
  }, [visible]);

  const sendDataStable = useCallback((data: string) => {
    sendDataRef.current?.(data);
  }, []);

  const sendForIme = useCallback((data: string) => sendDataRef.current?.(data) ?? false, []);

  useKeyboardModifier({
    terminalRef,
    activeModifier,
    onModifierUsed,
    sendData: sendDataStable,
  });

  useMobileKeyboard({ containerRef, terminalRef });

  useKoreanIME({ containerRef, terminalRef, send: sendForIme });

  useTerminalSocket({
    wsUrl,
    terminalRef,
    fitAddonRef,
    setConnectionDead,
    reconnectFnRef,
    sendDataRef,
    sendResizeRef,
    onSendDataReady,
    ready: socketReady,
  });

  useEffect(() => {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!terminal || !fitAddon) return;
    terminal.options.fontSize = fontSize;
    terminal.options.fontFamily = fontFamily;
    fitAddon.fit();
    sendResizeRef.current?.();
  }, [fontSize, fontFamily]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.theme = getTerminalTheme(themeId);
  }, [themeId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const terminal = new Terminal({
      cursorBlink: true,
      fontSize,
      fontFamily,
      vtExtensions: { kittyKeyboard: true },
      theme: getTerminalTheme(themeId),
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(container);
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    // Delegate clipboard/find shortcuts to the browser. macOS uses Cmd (so
    // Ctrl+C still sends SIGINT); Linux/Windows follow the common terminal
    // convention of Ctrl+Shift+C / Ctrl+Shift+V.
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const key = event.key.toLowerCase();
      if (event.metaKey && !event.ctrlKey && (key === 'c' || key === 'v' || key === 'a' || key === 'f')) {
        return false;
      }
      if (event.ctrlKey && event.shiftKey && (key === 'c' || key === 'v')) {
        return false;
      }
      return true;
    });

    // OSC 52: apps running in the PTY (Claude Code copy-on-select, opencode
    // copy, tmux clipboard=osc52, vim `:set clipboard=osc52`) copy by emitting
    // ESC ] 52 ; c ; <base64> BEL. Without a handler xterm silently drops it,
    // so the OS clipboard never updates and a paste yields whatever was copied
    // outside gosok. We honour writes only and ignore read requests ("?") so a
    // program can't exfiltrate the clipboard.
    //
    // The callback closure must read the *current* `isActive` at dispatch
    // time, not the value captured at handler-registration time — the
    // terminal instance outlives any single tab activation. We read it via
    // a ref so the always-on xterm callback never needs to be re-registered
    // when the active tab changes. Inactive tabs do zero clipboard work
    // (no writeText, no execCommand, no manual-copy prompt) and return
    // immediately so xterm doesn't queue the sequence for later.
    terminal.parser.registerOscHandler(52, (data) => {
      const generation = registeredGenerationRef.current;
      if (!shouldDispatchOsc52(isActiveRef.current, generation)) return true; // inactive / unregistered — swallow
      let text: string | null;
      try {
        text = decodeOsc52Payload(data);
      } catch (err) {
        console.warn('[terminal] OSC 52 payload decode failed', err);
        return true;
      }
      if (text === null) return true; // read request — never honour
      void writeOsc52(paneIdRef.current, generation!, text).then(({ strategy, dispatched, manualPrompt }) => {
        if (!dispatched && !manualPrompt) {
          console.warn('[terminal] OSC 52 clipboard write was not dispatched', { strategy });
        }
      });
      return true;
    });

    (window as unknown as { __GOSOK_TERMINAL__?: Terminal }).__GOSOK_TERMINAL__ = terminal;

    try {
      const webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => webglAddon.dispose());
      terminal.loadAddon(webglAddon);
    } catch {
      // WebGL2 unavailable — xterm falls back to canvas renderer automatically
    }

    const updateScrollState = () => {
      const buffer = terminal.buffer.active;
      setShowScrollDown(buffer.viewportY < buffer.baseY);
    };
    terminal.onScroll(updateScrollState);
    terminal.onWriteParsed(updateScrollState);

    document.fonts.load(`${fontSize}px MonoplexNerd`).then(() => fitAddon.fit());

    terminal.onTitleChange((title) => onTitleChange?.(title));

    // Trailing debounce: a window-edge drag fires ResizeObserver per layout
    // tick, and inline TUIs (Ink / Claude Code) leak one frame into
    // scrollback per SIGWINCH because their redraw doesn't reflow at the
    // previous size's wrap points. Wait for the drag (or mobile keyboard
    // animation) to settle, then resize once.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const applyResize = () => {
      fitAddon.fit();
      sendResizeRef.current?.();
    };
    const resizeObserver = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        applyResize();
      }, 80);
    });
    resizeObserver.observe(container);

    // Intentional: flips the gate that lets useTerminalSocket's effect run
    // after the Terminal instance is fully created. The hook bails out
    // early when ready=false, so this is the React-idiomatic way to sequence
    // "create xterm" then "open WS" without a second component.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSocketReady(true);

    return () => {
      resizeObserver.disconnect();
      if (resizeTimer) clearTimeout(resizeTimer);
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      setSocketReady(false);
    };
  }, [wsUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    onSelectModeReady?.(toggleSelectMode);
  }, [toggleSelectMode, onSelectModeReady]);

  useEffect(() => {
    onPasteReady?.(handlePaste);
  }, [handlePaste, onPasteReady]);

  // Install / tear down the manual-copy hook ONLY when this pane is the
  // active tab. Tagged with `paneIdRef.current` so escalations dispatch
  // to *only this pane's* UI handler and never leak to a sibling tab.
  //
  // Each (re)activation increments `generationRef` so that an OSC 52
  // dispatch in-flight when the pane goes inactive gets a stale
  // generation value; the corresponding manual-copy escalation in the
  // clipboard module drops it instead of dispatching to the new mount's
  // handler. `registeredGenerationRef` is mirrored to the value the
  // clipboard module knows about, so the OSC 52 callback can gate
  // `writeOsc52` calls on a live registration rather than racing the
  // effect that installs it.
  //
  // The cleanup additionally drops any pending manual-copy request
  // owned by this pane, and clears any local prompt state so a stale
  // prompt cannot appear after the user switches away (and would not
  // be re-displayed on the next mount either).
  useEffect(() => {
    if (!isActive) {
      // Pane going inactive: clear local state immediately so the
      // prompt doesn't linger, bump the generation so any in-flight
      // dispatch from a previous mount is invalidated, and null the
      // registered-generation ref so subsequent OSC callbacks swallow.
      setManualCopyState(null);
      generationRef.current += 1;
      registeredGenerationRef.current = null;
      return;
    }
    const paneId = paneIdRef.current;
    generationRef.current += 1;
    const thisGeneration = generationRef.current;
    registeredGenerationRef.current = thisGeneration;
    setManualCopyHandler(paneId, thisGeneration, (text) => showManualCopyPrompt(text));
    return () => {
      clearManualCopyHandler(paneId);
      registeredGenerationRef.current = null;
    };
  }, [isActive, showManualCopyPrompt]);

  const handleManualCopyClick = useCallback(async () => {
    if (manualCopyState === null || manualCopyState.kind !== 'pending') return;
    // Lifecycle guard: capture the generation + active state at click
    // start. If the pane is deactivated (or remounted with a new
    // generation) before `completeManualCopy` resolves, the callback
    // result is stale and must NOT mutate local state — otherwise a
    // switched-away tab would suddenly re-show a preview/prompt that
    // belongs to a tab the user can no longer see.
    const generationAtClick = generationRef.current;
    const activeAtClick = isActiveRef.current;
    const text = manualCopyState.text;
    const ok = await completeManualCopy(paneIdRef.current, text);
    if (!shouldApplyClickResult(activeAtClick, generationAtClick, isActiveRef.current, generationRef.current)) {
      return; // pane changed — drop the result
    }
    if (ok) {
      clearManualCopy();
    } else {
      showManualCopyPreview(text);
    }
  }, [manualCopyState, clearManualCopy, showManualCopyPreview]);

  const handleManualCopyRetry = useCallback(async () => {
    if (manualCopyState === null || manualCopyState.kind !== 'preview') return;
    // Same lifecycle guard as `handleManualCopyClick` — Retry runs the
    // same completeManualCopy call, so a tab switch during the retry
    // round-trip must drop the result.
    const generationAtClick = generationRef.current;
    const activeAtClick = isActiveRef.current;
    const text = manualCopyState.text;
    const ok = await completeManualCopy(paneIdRef.current, text);
    if (!shouldApplyClickResult(activeAtClick, generationAtClick, isActiveRef.current, generationRef.current)) {
      return; // pane changed — drop the result
    }
    if (ok) {
      clearManualCopy();
    }
    // If the retry also fails, keep the preview state so the user can
    // either click Retry again, dismiss, or use OS-native Ctrl/Cmd+C on
    // the focused preview.
  }, [manualCopyState, clearManualCopy]);

  return (
    <div
      className="relative w-full h-full overflow-hidden"
      style={{ background: themeBg }}
      data-testid="terminal-pane"
    >
      <div
        ref={containerRef}
        className="w-full h-full"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
      />
      {connectionDead && (
        <button
          type="button"
          onClick={() => reconnectFnRef.current?.()}
          data-testid="terminal-reconnect"
          className="absolute top-3 right-3 z-10 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[var(--ctp-red)]/90 text-[var(--on-accent)] text-xs font-medium shadow-lg backdrop-blur-sm hover:bg-[var(--ctp-red)] transition-colors cursor-pointer"
        >
          <RefreshCw size={13} />
          <span>Reconnect</span>
        </button>
      )}
      {!selectMode && !pasteMode && (
        <button
          type="button"
          onClick={handleDownloadDebug}
          disabled={debugBusy}
          data-testid="terminal-debug"
          title="Download debug bundle"
          aria-label="Download debug bundle"
          className={`absolute z-10 flex items-center justify-center w-7 h-7 rounded-full bg-[var(--ctp-surface1)]/70 text-[var(--ctp-subtext0)] shadow backdrop-blur-sm hover:bg-[var(--ctp-surface2)] hover:text-[var(--ctp-text)] transition-colors cursor-pointer disabled:opacity-50 ${connectionDead ? 'top-3 right-32' : 'top-3 right-3'}`}
        >
          <Bug size={13} />
        </button>
      )}
      {showScrollDown && !selectMode && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-4 right-4 z-10 flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-[var(--ctp-surface2)]/80 text-[var(--ctp-text)] text-xs shadow-lg backdrop-blur-sm hover:bg-[var(--ctp-surface2)] transition-opacity cursor-pointer"
        >
          <ArrowDown size={14} />
          <span>Bottom</span>
        </button>
      )}
      {selectMode && (
        <div className="absolute inset-0 z-20 flex flex-col" style={{ background: themeBg }}>
          <pre
            ref={selectOverlayRef}
            style={{
              flex: 1, overflow: 'auto', margin: 0,
              padding: '4px 8px',
              fontSize: `${fontSize}px`,
              fontFamily,
              lineHeight: 1.2,
              color: themeFg,
              background: themeBg,
              whiteSpace: 'pre',
              userSelect: 'text',
              WebkitUserSelect: 'text',
              wordBreak: 'break-all',
            }}
          >
            {selectText}
          </pre>
        </div>
      )}
      {pasteMode && (
        <div className="absolute inset-0 z-20 flex flex-col" style={{ background: themeBg }}>
          <div
            className="flex items-center justify-between px-3 py-2 border-b text-xs"
            style={{ borderColor: themeFg + '33', color: themeFg }}
          >
            <span>Long-press the area below and tap "Paste".</span>
            <button
              type="button"
              onClick={() => setPasteMode(false)}
              className="px-2 py-0.5 text-xs cursor-pointer hover:underline"
            >
              Cancel
            </button>
          </div>
          <textarea
            ref={pasteTextareaRef}
            autoFocus
            onPaste={handlePasteEvent}
            placeholder="Paste here"
            style={{
              flex: 1, margin: 0,
              padding: '8px',
              fontSize: `${fontSize}px`,
              fontFamily,
              lineHeight: 1.2,
              color: themeFg,
              background: themeBg,
              border: 'none',
              outline: 'none',
              resize: 'none',
            }}
          />
        </div>
      )}
      {manualCopyState !== null && !selectMode && !pasteMode && (
        manualCopyState.kind === 'pending' ? (
          <div
            className="absolute bottom-12 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3 py-2 rounded-lg shadow-lg backdrop-blur-sm"
            style={{ background: themeBg, color: themeFg, border: `1px solid ${themeFg}33` }}
            role="status"
            aria-live="polite"
            data-testid="manual-copy-prompt"
          >
            <ClipboardCopy size={14} />
            <span className="text-xs">
              {manualCopyState.text === ''
                ? 'Click to clear the clipboard.'
                : 'Click to copy selection to clipboard.'}
            </span>
            <button
              ref={manualCopyButtonRef}
              type="button"
              onClick={handleManualCopyClick}
              data-testid="manual-copy-button"
              className="px-2.5 py-1 rounded bg-[var(--ctp-surface2)] hover:bg-[var(--ctp-surface1)] text-xs font-medium cursor-pointer"
            >
              {manualCopyState.text === '' ? 'Clear' : 'Copy'}
            </button>
            <button
              type="button"
              onClick={clearManualCopy}
              data-testid="manual-copy-dismiss"
              className="px-2 py-0.5 text-xs cursor-pointer hover:underline"
            >
              Dismiss
            </button>
          </div>
        ) : (
          // Manual copy failed in the click context too. Surface the text
          // in a selectable readonly <textarea> so the user can use the
          // OS-native copy gesture (Ctrl/Cmd+C, or right-click → Copy).
          <div
            className="absolute bottom-12 left-1/2 -translate-x-1/2 z-20 flex flex-col gap-2 px-3 py-2 rounded-lg shadow-lg backdrop-blur-sm max-w-[80%]"
            style={{ background: themeBg, color: themeFg, border: `1px solid ${themeFg}33` }}
            role="alert"
            aria-live="polite"
            data-testid="manual-copy-preview"
          >
            <div className="flex items-center gap-2">
              <ClipboardCopy size={14} />
              <span className="text-xs">
                {manualCopyState.text === ''
                  ? 'Browser does not allow clearing the clipboard from this site. The clipboard was not modified.'
                  : 'Auto-copy failed. Select the text below and press Ctrl/Cmd+C to copy manually.'}
              </span>
              <button
                type="button"
                onClick={handleManualCopyRetry}
                data-testid="manual-copy-preview-retry"
                className="px-2 py-0.5 text-xs cursor-pointer hover:underline"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={clearManualCopy}
                data-testid="manual-copy-dismiss"
                className="px-2 py-0.5 text-xs cursor-pointer hover:underline ml-auto"
              >
                Dismiss
              </button>
            </div>
            <textarea
              readOnly
              value={manualCopyState.text}
              onFocus={(e) => e.currentTarget.select()}
              data-testid="manual-copy-preview-textarea"
              style={{
                width: '100%',
                minHeight: '3em',
                maxHeight: '10em',
                fontSize: `${fontSize * 0.85}px`,
                fontFamily,
                lineHeight: 1.2,
                color: themeFg,
                background: themeBg,
                border: `1px solid ${themeFg}33`,
                borderRadius: '4px',
                padding: '4px 6px',
                resize: 'vertical',
              }}
            />
          </div>
        )
      )}
    </div>
  );
}
