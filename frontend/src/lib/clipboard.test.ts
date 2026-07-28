import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeOsc52Payload, writeToClipboard } from './clipboard';

// Encode a UTF-8 string to base64 without pulling in Buffer (Node-only) or
// `btoa` (which throws on non-ASCII). Mirrors what `decodeOsc52Payload`
// expects to see in the OSC 52 payload from real PTY clients.
const b64 = (s: string): string => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

interface FakeTextarea {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  focused: boolean;
  selected: boolean;
  removed: boolean;
  attrs: Record<string, string>;
  style: Record<string, string>;
  setAttribute: (name: string, value: string) => void;
  focus: () => void;
  select: () => void;
  setSelectionRange: (start: number, end: number) => void;
  remove: () => void;
}

function createMockDocument(execResult: { ok: boolean } = { ok: true }, opts: { execThrows?: boolean } = {}) {
  const textareas: FakeTextarea[] = [];
  const body = {
    contains: (el: FakeTextarea) => textareas.includes(el) && !el.removed,
    // appendChild is implicit in the createElement spy for this test
    appendChild: () => undefined,
  };
  const activeElement: FakeTextarea | null = null;
  const createElement = vi.fn((tag: string) => {
    if (tag !== 'textarea') {
      throw new Error(`unexpected tag ${tag}`);
    }
    const ta: FakeTextarea = {
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      focused: false,
      selected: false,
      removed: false,
      attrs: {},
      style: {},
      setAttribute: vi.fn(function (this: FakeTextarea, name: string, value: string) {
        this.attrs[name] = value;
      }),
      focus: vi.fn(function (this: FakeTextarea) { this.focused = true; }),
      select: vi.fn(function (this: FakeTextarea) { this.selected = true; }),
      setSelectionRange: vi.fn(function (this: FakeTextarea, start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
      }),
      remove: vi.fn(function (this: FakeTextarea) { this.removed = true; }),
    };
    textareas.push(ta);
    return ta;
  });
  const execCommand = vi.fn(() => {
    if (opts.execThrows) throw new Error('copy failed');
    return execResult.ok;
  });
  const document = {
    createElement,
    body,
    activeElement,
    execCommand,
  };
  return { document, textareas, createElement, execCommand };
}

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

  it('throws on malformed base64 so the OSC handler can log + ignore', () => {
    expect(() => decodeOsc52Payload('c;!!!not-base64!!!')).toThrow();
  });

  it('throws when the separator is missing (not a read request)', () => {
    expect(() => decodeOsc52Payload('nocolon')).toThrow(/missing ';' separator/);
  });
});

describe('writeToClipboard', () => {
  let navigatorStub: { clipboard?: { writeText?: ReturnType<typeof vi.fn> } } | undefined;
  let mockDoc: ReturnType<typeof createMockDocument>;

  beforeEach(() => {
    mockDoc = createMockDocument();
    navigatorStub = undefined;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function installGlobals() {
    vi.stubGlobal('navigator', navigatorStub);
    vi.stubGlobal('document', mockDoc.document);
  }

  it('uses navigator.clipboard.writeText when the async API is available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    navigatorStub = { clipboard: { writeText } };
    installGlobals();

    const strategy = await writeToClipboard('hello');

    expect(strategy).toBe('async-api');
    expect(writeText).toHaveBeenCalledWith('hello');
    expect(mockDoc.createElement).not.toHaveBeenCalled();
    expect(mockDoc.execCommand).not.toHaveBeenCalled();
  });

  it('falls back to document.execCommand when navigator.clipboard is undefined (HTTP LAN)', async () => {
    navigatorStub = {};
    installGlobals();

    const strategy = await writeToClipboard('hello');

    expect(strategy).toBe('exec-command');
    expect(mockDoc.createElement).toHaveBeenCalledWith('textarea');
    expect(mockDoc.execCommand).toHaveBeenCalledWith('copy');
    expect(mockDoc.textareas[0].value).toBe('hello');
    expect(mockDoc.textareas[0].focused).toBe(true);
    expect(mockDoc.textareas[0].selected).toBe(true);
    expect(mockDoc.textareas[0].selectionStart).toBe(0);
    expect(mockDoc.textareas[0].selectionEnd).toBe('hello'.length);
    expect(mockDoc.textareas[0].removed).toBe(true);
  });

  it('falls back to document.execCommand when navigator.clipboard.writeText is undefined', async () => {
    navigatorStub = { clipboard: {} };
    installGlobals();

    const strategy = await writeToClipboard('hello');

    expect(strategy).toBe('exec-command');
    expect(mockDoc.execCommand).toHaveBeenCalledWith('copy');
  });

  it('falls back when the async API rejects (e.g. document not focused)', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const writeText = vi.fn().mockRejectedValue(new Error('Document is not focused'));
    navigatorStub = { clipboard: { writeText } };
    installGlobals();

    const strategy = await writeToClipboard('hello');

    expect(strategy).toBe('exec-command');
    expect(writeText).toHaveBeenCalledOnce();
    expect(mockDoc.execCommand).toHaveBeenCalledWith('copy');
    expect(consoleWarn).toHaveBeenCalled();
  });

  it('removes the temporary textarea even when execCommand throws', async () => {
    navigatorStub = {};
    const throwingDoc = createMockDocument({ ok: true }, { execThrows: true });
    vi.stubGlobal('navigator', navigatorStub);
    vi.stubGlobal('document', throwingDoc.document);

    await expect(writeToClipboard('hello')).rejects.toThrow('copy failed');
    expect(throwingDoc.textareas[0].removed).toBe(true);
  });

  it('throws when execCommand returns false', async () => {
    navigatorStub = {};
    const failingDoc = createMockDocument({ ok: false });
    vi.stubGlobal('navigator', navigatorStub);
    vi.stubGlobal('document', failingDoc.document);

    await expect(writeToClipboard('hello')).rejects.toThrow(/returned false/);
    expect(failingDoc.textareas[0].removed).toBe(true);
  });
});
