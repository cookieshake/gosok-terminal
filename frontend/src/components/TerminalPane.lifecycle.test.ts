import { describe, expect, it } from 'vitest';
import { shouldApplyClickResult, shouldDispatchOsc52 } from './TerminalPane.lifecycle';

describe('shouldApplyClickResult — click lifecycle guard', () => {
  it('returns true when active + generation unchanged', () => {
    expect(shouldApplyClickResult(true, 7, true, 7)).toBe(true);
  });

  it('returns false when pane was inactive at click time', () => {
    expect(shouldApplyClickResult(false, 7, true, 7)).toBe(false);
  });

  it('returns false when pane is no longer active', () => {
    expect(shouldApplyClickResult(true, 7, false, 7)).toBe(false);
  });

  it('returns false when generation bumped during in-flight click', () => {
    // Tab switch + remount with new generation.
    expect(shouldApplyClickResult(true, 7, true, 8)).toBe(false);
  });

  it('returns false when active=false even if generation unchanged', () => {
    // Click only ever fires when active, but the helper is defensive:
    // an inactive-at-click snapshot never applies its result.
    expect(shouldApplyClickResult(false, 7, false, 7)).toBe(false);
  });

  it('returns false when generation mismatch with active=false→false', () => {
    expect(shouldApplyClickResult(false, 7, false, 99)).toBe(false);
  });
});

describe('shouldDispatchOsc52 — registered generation guard', () => {
  it('returns true when active and a generation is registered', () => {
    expect(shouldDispatchOsc52(true, 5)).toBe(true);
  });

  it('returns false when inactive regardless of generation', () => {
    expect(shouldDispatchOsc52(false, 5)).toBe(false);
    expect(shouldDispatchOsc52(false, null)).toBe(false);
  });

  it('returns false when active but no handler registered', () => {
    // Pane reactivated render hasn't yet run the manual-copy effect.
    expect(shouldDispatchOsc52(true, null)).toBe(false);
  });

  it('returns true for generation 0 (falsy but valid)', () => {
    expect(shouldDispatchOsc52(true, 0)).toBe(true);
  });
});
