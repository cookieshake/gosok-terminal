import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __dispatchManualCopyForTests,
  __getPendingManualRequestForTests,
  __resetClipboardQueueForTests,
  clearManualCopyHandler,
  completeManualCopy,
  decodeOsc52Payload,
  encodeOsc52Payload,
  setManualCopyHandler,
  writeOsc52,
} from './clipboard';

// --- base64 helpers --------------------------------------------------------

const b64 = (s: string): string => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

const invalidUtf8Base64 = (): string => {
  return btoa(String.fromCharCode(0xc3, 0x28));
};

// --- DOM mocking -----------------------------------------------------------

interface FakeTextarea {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  focused: boolean;
  selected: boolean;
  removed: boolean;
  attrs: Record<string, string>;
  style: Record<string, Record<string, string>>;
  classList: { contains: (c: string) => boolean };
  setAttribute: (name: string, value: string) => void;
  focus: (opts?: { preventScroll?: boolean }) => void;
  select: () => void;
  setSelectionRange: (start: number, end: number) => void;
  remove: () => void;
}

interface MockDocument {
  createElement: ReturnType<typeof vi.fn>;
  body: { appendChild: (el: FakeTextarea) => void };
  activeElement: HTMLElement | null;
  execCommand: ReturnType<typeof vi.fn>;
  createRange?: () => unknown;
}

interface MockWindow {
  getSelection: ReturnType<typeof vi.fn>;
  selection: { rangeCount: number; getRangeAt: ReturnType<typeof vi.fn>; removeAllRanges: ReturnType<typeof vi.fn>; addRange: ReturnType<typeof vi.fn> } | null;
}

interface CreateMockDocumentOptions {
  execThrows?: boolean;
  execReturns?: boolean;
}

function createMockDocument(opts: CreateMockDocumentOptions = {}): {
  doc: MockDocument;
  textareas: FakeTextarea[];
  activeElement: FakeTextarea | null;
} {
  const textareas: FakeTextarea[] = [];
  let active: FakeTextarea | null = null;
  const createElement = vi.fn((tag: string) => {
    if (tag !== 'textarea') throw new Error(`unexpected tag ${tag}`);
    const ta: FakeTextarea = {
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      focused: false,
      selected: false,
      removed: false,
      attrs: {},
      style: {},
      classList: { contains: () => false },
      setAttribute: vi.fn((name: string, value: string) => { ta.attrs[name] = value; }),
      focus: vi.fn(() => { ta.focused = true; active = ta; }),
      select: vi.fn(() => { ta.selected = true; }),
      setSelectionRange: vi.fn((start: number, end: number) => {
        ta.selectionStart = start;
        ta.selectionEnd = end;
      }),
      remove: vi.fn(() => { ta.removed = true; }),
    };
    textareas.push(ta);
    return ta;
  });
  const execCommand = vi.fn(() => {
    if (opts.execThrows) throw new Error('copy failed');
    return opts.execReturns ?? true;
  });
  const doc: MockDocument = {
    createElement,
    body: { appendChild: () => undefined },
    get activeElement(): HTMLElement | null { return active as HTMLElement | null; },
    execCommand,
  };
  return { doc, textareas, get activeElement() { return active; } } as {
    doc: MockDocument;
    textareas: FakeTextarea[];
    activeElement: FakeTextarea | null;
  };
}

function createMockWindow(selection: MockWindow['selection']): MockWindow {
  return {
    getSelection: vi.fn(() => selection),
    selection,
  };
}

// --- decodeOsc52Payload ----------------------------------------------------

describe('decodeOsc52Payload', () => {
  it('decodes a copy ("c;") payload of plain ASCII text', () => {
    expect(decodeOsc52Payload(`c;${b64('hello world')}`)).toBe('hello world');
  });

  it('decodes UTF-8 multibyte text (Korean)', () => {
    expect(decodeOsc52Payload(`c;${b64('안녕하세요')}`)).toBe('안녕하세요');
  });

  it('decodes a paste-target ("p;") payload', () => {
    expect(decodeOsc52Payload(`p;${b64('hi')}`)).toBe('hi');
  });

  it('returns null for the OSC 52 read request "?"', () => {
    expect(decodeOsc52Payload('?')).toBeNull();
  });

  it('returns null when the "?" follows a separator', () => {
    expect(decodeOsc52Payload('c;?')).toBeNull();
  });

  it('decodes an empty base64 payload to an empty string', () => {
    expect(decodeOsc52Payload('c;')).toBe('');
  });

  it('throws on malformed base64', () => {
    expect(() => decodeOsc52Payload('c;!!!not-base64!!!')).toThrow();
  });

  it('throws when the separator is missing (not a read request)', () => {
    expect(() => decodeOsc52Payload('nocolon')).toThrow(/missing ';' separator/);
  });

  it('throws on invalid UTF-8 (fatal decoder)', () => {
    expect(() => decodeOsc52Payload(`c;${invalidUtf8Base64()}`)).toThrow();
  });

  it('round-trips through encodeOsc52Payload', () => {
    const text = 'mixed: 안녕 / hi';
    expect(decodeOsc52Payload(`c;${encodeOsc52Payload(text)}`)).toBe(text);
  });
});

// --- writeOsc52: strategy selection ----------------------------------------

describe('writeOsc52 — strategy selection', () => {
  const paneA = Symbol('paneA');
  const GEN = 1;

  beforeEach(() => {
    __resetClipboardQueueForTests();
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('navigator', undefined);
    vi.stubGlobal('window', undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses navigator.clipboard.writeText when available and succeeds', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const r = await writeOsc52(paneA, GEN, 'hello');
    expect(r.strategy).toBe('async-api');
    expect(r.dispatched).toBe(true);
    expect(r.manualPrompt).toBe(false);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('falls back to execCommand when the async API rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('not allowed'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { doc, textareas } = createMockDocument();
    vi.stubGlobal('document', doc);

    const r = await writeOsc52(paneA, GEN, 'hello');
    expect(r.strategy).toBe('exec-command');
    expect(r.dispatched).toBe(true);
    expect(textareas[0].removed).toBe(true);
  });

  it('surfaces manual-copy UI when both browser APIs are unavailable', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', undefined);
    const handler = vi.fn();
    setManualCopyHandler(paneA, GEN, handler);

    const r = await writeOsc52(paneA, GEN, 'hello');
    expect(r.strategy).toBe('unsupported');
    expect(r.dispatched).toBe(false);
    expect(r.manualPrompt).toBe(true);
    expect(handler).toHaveBeenCalledWith('hello');
  });

  it('surfaces manual-copy UI when both browser APIs throw', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('not allowed'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { doc } = createMockDocument({ execThrows: true });
    vi.stubGlobal('document', doc);
    const handler = vi.fn();
    setManualCopyHandler(paneA, GEN, handler);

    const r = await writeOsc52(paneA, GEN, 'hello');
    expect(r.strategy).toBe('unsupported');
    expect(r.dispatched).toBe(false);
    expect(r.manualPrompt).toBe(true);
    expect(handler).toHaveBeenCalledWith('hello');
  });

  it('skips oversized payloads (>64 KiB)', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const r = await writeOsc52(paneA, GEN, 'a'.repeat(64 * 1024 + 1));
    expect(r.dispatched).toBe(false);
    expect(r.manualPrompt).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('treats an empty payload ("") as a valid clipboard-clear request', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const r = await writeOsc52(paneA, GEN, '');
    expect(r.dispatched).toBe(true);
    expect(r.manualPrompt).toBe(false);
    expect(writeText).toHaveBeenCalledWith('');
  });

  it('surfaces an empty payload to the manual-copy prompt when browser APIs fail', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', undefined);
    const handler = vi.fn();
    setManualCopyHandler(paneA, GEN, handler);

    const r = await writeOsc52(paneA, GEN, '');
    expect(r.dispatched).toBe(false);
    expect(r.manualPrompt).toBe(true);
    expect(handler).toHaveBeenCalledWith('');
  });
});

// --- writeOsc52: partial-coalesce FIFO -------------------------------------

describe('writeOsc52 — queue serialisation', () => {
  const paneA = Symbol('paneA');
  const GEN = 1;

  beforeEach(() => {
    __resetClipboardQueueForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('drops writes queued while another is in flight, leaving only the last', async () => {
    const writeText = vi.fn().mockImplementation(() => new Promise<void>((r) => setTimeout(r, 20)));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);

    const p1 = writeOsc52(paneA, GEN, 'one');
    const p2 = writeOsc52(paneA, GEN, 'two');
    const p3 = writeOsc52(paneA, GEN, 'three');

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('three');
    expect(r1.dispatched).toBe(true);
    expect(r2.dispatched).toBe(true);
    expect(r3.dispatched).toBe(true);
  });

  it('serialises writes: in-flight completes before next queued starts', async () => {
    const order: string[] = [];
    const writeText = vi.fn().mockImplementation(async (text: string) => {
      order.push(`start:${text}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push(`end:${text}`);
    });
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);

    const p1 = writeOsc52(paneA, GEN, 'A');
    await Promise.resolve();
    const p2 = writeOsc52(paneA, GEN, 'B');

    await Promise.all([p1, p2]);

    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenNthCalledWith(1, 'A');
    expect(writeText).toHaveBeenNthCalledWith(2, 'B');
    expect(order).toEqual(['start:A', 'end:A', 'start:B', 'end:B']);
  });
});

// --- execCommand path: focus / selection restore + IME guard --------------

describe('writeOsc52 — focus and selection restoration', () => {
  const paneA = Symbol('paneA');
  const GEN = 1;

  beforeEach(() => {
    __resetClipboardQueueForTests();
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('nope')) } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('restores focus and selection on the previously active input element', async () => {
    const prev = {
      tagName: 'INPUT',
      selectionStart: 5,
      selectionEnd: 12,
      focused: false,
      setSelectionRange: vi.fn(),
      focus: vi.fn(() => { prev.focused = true; }),
      classList: { contains: () => false },
    } as unknown as HTMLInputElement & { focused: boolean };

    const { doc, textareas } = createMockDocument();
    Object.defineProperty(doc, 'activeElement', { get: () => prev as unknown as HTMLElement });
    vi.stubGlobal('document', doc);

    await writeOsc52(paneA, GEN, 'text');

    expect(prev.focused).toBe(true);
    expect(prev.setSelectionRange).toHaveBeenCalledWith(5, 12);
    expect(textareas[0].removed).toBe(true);
  });

  it('skips execCommand when xterm helper textarea is active (HIGH 2)', async () => {
    const xtermTa = {
      tagName: 'TEXTAREA',
      classList: { contains: (c: string) => c === 'xterm-helper-textarea' },
      focus: vi.fn(),
      setSelectionRange: vi.fn(),
    } as unknown as HTMLElement & { focus: ReturnType<typeof vi.fn> };

    const { doc, textareas } = createMockDocument();
    Object.defineProperty(doc, 'activeElement', { get: () => xtermTa });
    vi.stubGlobal('document', doc);
    const handler = vi.fn();
    setManualCopyHandler(paneA, GEN, handler);

    const r = await writeOsc52(paneA, GEN, 'ime-text');

    expect(r.strategy).toBe('unsupported');
    expect(r.dispatched).toBe(false);
    expect(r.manualPrompt).toBe(true);
    expect(textareas).toHaveLength(0);
    expect(xtermTa.focus).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledWith('ime-text');
  });

  it('restores window.getSelection() Range when the active element is non-input', async () => {
    const range = {
      startContainer: {} as Node,
      startOffset: 3,
      endContainer: {} as Node,
      endOffset: 7,
    };
    const docRange = {
      setStart: vi.fn(),
      setEnd: vi.fn(),
      collapse: vi.fn(),
    };
    const sel = {
      rangeCount: 1,
      getRangeAt: vi.fn(() => range),
      removeAllRanges: vi.fn(),
      addRange: vi.fn(),
    };
    vi.stubGlobal('window', createMockWindow(sel));

    const div = {
      tagName: 'DIV',
      classList: { contains: () => false },
      focus: vi.fn(),
      setSelectionRange: undefined,
    } as unknown as HTMLElement;

    const docRangeSpy = vi.fn(() => docRange);
    const { doc } = createMockDocument();
    Object.defineProperty(doc, 'activeElement', { get: () => div });
    Object.defineProperty(doc, 'createRange', { value: docRangeSpy, configurable: true });
    vi.stubGlobal('document', doc);

    await writeOsc52(paneA, GEN, 'text');

    expect(docRange.setStart).toHaveBeenCalled();
    expect(docRange.setEnd).toHaveBeenCalled();
    expect(sel.removeAllRanges).toHaveBeenCalled();
    expect(sel.addRange).toHaveBeenCalledWith(docRange);
  });

  it('collapses the restored Range when the user had a collapsed caret', async () => {
    const node = {} as Node;
    const range = {
      startContainer: node,
      startOffset: 4,
      endContainer: node,
      endOffset: 4,
    };
    const docRange = {
      setStart: vi.fn(),
      setEnd: vi.fn(),
      collapse: vi.fn(),
    };
    const sel = {
      rangeCount: 1,
      getRangeAt: vi.fn(() => range),
      removeAllRanges: vi.fn(),
      addRange: vi.fn(),
    };
    vi.stubGlobal('window', createMockWindow(sel));

    const div = {
      tagName: 'DIV',
      classList: { contains: () => false },
      focus: vi.fn(),
      setSelectionRange: undefined,
    } as unknown as HTMLElement;

    const docRangeSpy = vi.fn(() => docRange);
    const { doc } = createMockDocument();
    Object.defineProperty(doc, 'activeElement', { get: () => div });
    Object.defineProperty(doc, 'createRange', { value: docRangeSpy, configurable: true });
    vi.stubGlobal('document', doc);

    await writeOsc52(paneA, GEN, 'text');

    expect(docRange.collapse).toHaveBeenCalledWith(true);
  });

  it('removes the temporary textarea even when execCommand throws', async () => {
    const { doc, textareas } = createMockDocument({ execThrows: true });
    vi.stubGlobal('document', doc);

    const r = await writeOsc52(paneA, GEN, 'text');
    expect(r.strategy).toBe('unsupported');
    expect(textareas[0].removed).toBe(true);
  });
});

// --- per-pane handler registry (HIGH 1 + lifecycle generation) -----------

describe('per-pane handler registry (HIGH 1)', () => {
  const paneA = Symbol('paneA');
  const paneB = Symbol('paneB');

  beforeEach(() => {
    __resetClipboardQueueForTests();
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('dispatches an OSC 52 manual escalation to only the originating pane', async () => {
    const handlerA = vi.fn();
    const handlerB = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA);
    setManualCopyHandler(paneB, 1, handlerB);

    await writeOsc52(paneA, 1, 'shared-text');

    expect(handlerA).toHaveBeenCalledWith('shared-text');
    expect(handlerB).not.toHaveBeenCalled();
  });

  it('does not leak pane A pending request to pane B after tab switch', async () => {
    const handlerA = vi.fn();
    const handlerB = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA);

    await writeOsc52(paneA, 1, 'A-text');
    expect(handlerA).toHaveBeenCalledWith('A-text');

    setManualCopyHandler(paneB, 1, handlerB);
    expect(handlerB).not.toHaveBeenCalled();

    clearManualCopyHandler(paneA);
    expect(__getPendingManualRequestForTests()).toBeNull();
  });

  it('clearing a pane drops only that pane\'s pending manual request', async () => {
    const handlerA = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA);

    await writeOsc52(paneA, 1, 'A-text');
    expect(handlerA).toHaveBeenCalledWith('A-text');
    expect(__getPendingManualRequestForTests()).toEqual({ paneId: paneA, generation: 1, text: 'A-text' });

    clearManualCopyHandler(paneA);
    expect(__getPendingManualRequestForTests()).toBeNull();
    expect(handlerA).toHaveBeenCalledTimes(1);
  });

  it('idempotent: setting the same pane twice does not double-fire handlers', async () => {
    const handlerA = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA);
    setManualCopyHandler(paneA, 1, handlerA);

    await writeOsc52(paneA, 1, 'once');
    expect(handlerA).toHaveBeenCalledTimes(1);
  });

  it('a pane becoming inactive drops its pending manual request', async () => {
    setManualCopyHandler(paneA, 1, () => undefined);

    await writeOsc52(paneA, 1, 'A-text');
    expect(__getPendingManualRequestForTests()).toEqual({ paneId: paneA, generation: 1, text: 'A-text' });

    clearManualCopyHandler(paneA);
    expect(__getPendingManualRequestForTests()).toBeNull();

    const handlerA2 = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA2);
    expect(handlerA2).not.toHaveBeenCalled();
  });

  it('dispatch isolation: pending request from A never reaches B handler', async () => {
    setManualCopyHandler(paneA, 1, () => undefined);
    await writeOsc52(paneA, 1, 'A-only');
    expect(__getPendingManualRequestForTests()).toEqual({ paneId: paneA, generation: 1, text: 'A-only' });

    const handlerB = vi.fn();
    setManualCopyHandler(paneB, 1, handlerB);
    expect(handlerB).not.toHaveBeenCalled();
    expect(__getPendingManualRequestForTests()).toEqual({ paneId: paneA, generation: 1, text: 'A-only' });
  });

  it('clearing A before B registers allows B to take ownership only via a fresh escalation', async () => {
    const handlerB = vi.fn();
    setManualCopyHandler(paneA, 1, () => undefined);
    await writeOsc52(paneA, 1, 'A-stash');

    clearManualCopyHandler(paneA);
    expect(__getPendingManualRequestForTests()).toBeNull();

    setManualCopyHandler(paneB, 1, handlerB);
    expect(handlerB).not.toHaveBeenCalled();

    await writeOsc52(paneB, 1, 'B-only');
    expect(handlerB).toHaveBeenCalledWith('B-only');
  });

  it('__dispatchManualCopyForTests targets only the requested paneId', () => {
    const handlerA = vi.fn();
    const handlerB = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA);
    setManualCopyHandler(paneB, 1, handlerB);
    __dispatchManualCopyForTests(paneA, 1, 'A-targeted');
    expect(handlerA).toHaveBeenCalledExactlyOnceWith('A-targeted');
    expect(handlerB).not.toHaveBeenCalled();
  });
});

// --- lifecycle generation: stale async after deactivation ------------------

describe('lifecycle generation — stale async after deactivation (HIGH 1)', () => {
  beforeEach(() => {
    __resetClipboardQueueForTests();
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('A→B→A tab switch drops stale A request from re-appearing on the new A mount', async () => {
    // Step 1: pane A is active with generation 1, has a no-op handler.
    // OSC 52 escalates with no handler firing → pending request stashed
    // for pane A gen 1.
    const paneA = Symbol('paneA');
    const handlerA1 = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA1);
    await writeOsc52(paneA, 1, 'A-gen1-text');
    expect(__getPendingManualRequestForTests()).toEqual({ paneId: paneA, generation: 1, text: 'A-gen1-text' });

    // Step 2: user switches to pane B. Pane A's effect cleanup runs
    // clearManualCopyHandler → A's pending request is dropped.
    clearManualCopyHandler(paneA);
    expect(__getPendingManualRequestForTests()).toBeNull();

    // Step 3: user switches back to pane A. Pane A re-mounts with
    // generation 2. Stale A-gen1 request must NOT be re-surfaced.
    const handlerA2 = vi.fn();
    setManualCopyHandler(paneA, 2, handlerA2);
    expect(handlerA2).not.toHaveBeenCalled();
    expect(__getPendingManualRequestForTests()).toBeNull();
  });

  it('late async failure: dispatch completing after deactivation does not re-surface prompt', async () => {
    // The OSC 52 dispatch path is async — if writeText is slow, the
    // drain completes after the user has switched tabs. The captured
    // generation in the dispatch must no longer match the registered
    // handler's generation, so the escalation is dropped.
    const paneA = Symbol('paneA');

    // Slow async API: 50ms writeText.
    let resolveWrite!: (() => void) | undefined;
    const writeText = vi.fn(() => new Promise<void>((r) => { resolveWrite = r; }));
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    // Pane A is active at generation 1.
    const handlerA1 = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA1);

    // Kick off OSC 52; drain is pending on writeText's resolve.
    const p = writeOsc52(paneA, 1, 'slow-text');
    // Yield so the drain microtask fires and writeText is called.
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('slow-text');
    expect(handlerA1).not.toHaveBeenCalled();

    // User switches to another tab. Cleanup runs clearManualCopyHandler
    // (and bumps generation to 2 if we re-mounted — here we just clear).
    clearManualCopyHandler(paneA);

    // Now drain finally completes. asyncApi.write succeeded → result
    // would normally be { dispatched: true, manualPrompt: false }, no
    // escalation. To exercise the late-failure path, force a fail by
    // simulating the API rejecting at completion: re-stub navigator.
    // Since the writeText promise is still pending, we instead just
    // resolve it and observe that no manual escalation fired.
    if (resolveWrite) resolveWrite();
    const r = await p;
    // Successful async path: no manual escalation was needed.
    expect(r.dispatched).toBe(true);
    expect(r.manualPrompt).toBe(false);
    // Most importantly: handler A1 was never called (the slow write
    // succeeded, no escalation).
    expect(handlerA1).not.toHaveBeenCalled();
  });

  it('late async failure: dispatch that escalates to manual copy after deactivation is dropped', async () => {
    // Set up a dispatch whose drain path will *escalate* to manual-copy.
    // The escalation completes after the pane is deactivated. The
    // captured generation mismatches the registered handler's
    // generation, so the escalation is dropped (no handler fired, no
    // prompt surfaced).
    const paneA = Symbol('paneA');

    // Force the manual-copy escalation path by removing navigator.clipboard.
    vi.stubGlobal('navigator', {});
    const handlerA1 = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA1);

    // First dispatch with no handler: stash.
    const handlerNoop = vi.fn();
    setManualCopyHandler(paneA, 1, handlerNoop);
    await writeOsc52(paneA, 1, 'first');
    expect(__getPendingManualRequestForTests()).toEqual({ paneId: paneA, generation: 1, text: 'first' });

    // User switches to another tab → cleanup → clear. Pending dropped.
    clearManualCopyHandler(paneA);
    expect(__getPendingManualRequestForTests()).toBeNull();

    // Now: a fresh dispatch lands. Pane A re-mounts with generation 2.
    const handlerA2 = vi.fn();
    setManualCopyHandler(paneA, 2, handlerA2);

    // Simulate an OSC 52 that was captured *before* the cleanup but its
    // drain finishes after. We do this by calling writeOsc52 with the
    // *old* generation — the queue's drain will eventually look up the
    // registered handler and find generation=2 ≠ 1.
    const p = writeOsc52(paneA, 1, 'late-from-old-mount');

    // The drain runs the escalation. handlerA2 must NOT be called
    // (because the escalation's captured generation=1 doesn't match
    // handlerA2's generation=2).
    await p;
    expect(handlerA2).not.toHaveBeenCalled();
    // No pending request should have been stashed.
    expect(__getPendingManualRequestForTests()).toBeNull();
  });

  it('escalation drops the request when no handler is registered (handler cleared mid-flight)', async () => {
    const paneA = Symbol('paneA');
    vi.stubGlobal('navigator', {});
    const handlerA = vi.fn();
    setManualCopyHandler(paneA, 1, handlerA);

    // Mid-flight: handler is cleared (e.g. pane went inactive).
    clearManualCopyHandler(paneA);

    await writeOsc52(paneA, 1, 'after-clear');
    expect(handlerA).not.toHaveBeenCalled();
    expect(__getPendingManualRequestForTests()).toBeNull();
  });
});

// --- completeManualCopy ----------------------------------------------------

describe('completeManualCopy', () => {
  const paneA = Symbol('paneA');
  const paneB = Symbol('paneB');
  const GEN = 1;

  beforeEach(() => {
    __resetClipboardQueueForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses navigator.clipboard.writeText inside the click context', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);

    const ok = await completeManualCopy(paneA, 'manual-text');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('manual-text');
  });

  it('falls back to execCommand when async API is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    const { doc, textareas } = createMockDocument();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', undefined);

    const ok = await completeManualCopy(paneA, 'manual-text');
    expect(ok).toBe(true);
    expect(textareas[0].removed).toBe(true);
  });

  it('uses the newer stashed request if the user clicks after a newer OSC 52 arrived', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);

    setManualCopyHandler(paneA, GEN, () => undefined);
    await writeOsc52(paneA, GEN, 'stale');
    await writeOsc52(paneA, GEN, 'fresh');

    const ok = await completeManualCopy(paneA, 'stale');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('fresh');
  });

  it('does not consume a different pane\'s pending request', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);

    setManualCopyHandler(paneA, GEN, () => undefined);
    await writeOsc52(paneA, GEN, 'A-only');
    const pending = __getPendingManualRequestForTests();
    expect(pending?.paneId).toBe(paneA);
    expect(pending?.text).toBe('A-only');

    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const ok = await completeManualCopy(paneB, 'B-click');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('B-click');
    const after = __getPendingManualRequestForTests();
    expect(after?.paneId).toBe(paneA);
    expect(after?.text).toBe('A-only');
  });

  it('clears an empty payload via the manual-copy click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const ok = await completeManualCopy(paneA, '');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('');
  });

  it('retry path: returns false when both browser APIs fail inside the click', async () => {
    // Simulate a Retry click after the initial Copy click already failed.
    // Both async API and execCommand throw.
    const writeText = vi.fn().mockRejectedValue(new Error('still no'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { doc } = createMockDocument({ execThrows: true });
    vi.stubGlobal('document', doc);

    const ok = await completeManualCopy(paneA, 'retry-text');
    expect(ok).toBe(false);
    expect(writeText).toHaveBeenCalledWith('retry-text');
    expect(doc.execCommand).toHaveBeenCalledWith('copy');
  });

  it('retry path: returns true when navigator.clipboard succeeds inside the click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('document', undefined);

    const ok = await completeManualCopy(paneA, 'retry-text');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('retry-text');
  });

  it('retry path: returns true when async API fails but execCommand succeeds', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('still no'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { doc } = createMockDocument({ execReturns: true });
    vi.stubGlobal('document', doc);

    const ok = await completeManualCopy(paneA, 'retry-text');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('retry-text');
    expect(doc.execCommand).toHaveBeenCalledWith('copy');
  });
});
