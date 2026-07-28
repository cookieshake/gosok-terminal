// Pure-function helpers extracted from TerminalPane for testability.
//
// React component code is not exercised by vitest (no jsdom, no React
// renderer installed in this project). To still cover the lifecycle
// guards that gate click handlers and OSC 52 dispatches, the decision
// logic lives here as plain functions and the component invokes them.
//
// None of these helpers are exported from the package barrel — they're
// imported directly by the component and by the test suite.

/**
 * Lifecycle guard for the click handlers on the manual-copy prompt and
 * its Retry button. After awaiting `completeManualCopy`, the click
 * result is only safe to apply to local UI state if the pane is still
 * the active tab AND the captured generation still matches the current
 * one. Anything else means a tab switch (or remount) happened during
 * the in-flight clipboard call, and the resolved result belongs to a
 * pane the user can no longer see.
 *
 * Returns `true` if it is safe to apply the result, `false` to drop it.
 */
export function shouldApplyClickResult(
  activeAtClick: boolean,
  generationAtClick: number,
  activeNow: boolean,
  generationNow: number,
): boolean {
  if (!activeAtClick) return false;
  if (!activeNow) return false;
  if (generationAtClick !== generationNow) return false;
  return true;
}

/**
 * Gate for the OSC 52 callback (registered once at TerminalPane mount
 * with xterm). The callback is allowed to dispatch to the clipboard
 * module only when the pane is *currently active* AND a manual-copy
 * handler is *currently registered* for the generation captured at
 * effect time. This closes the small race window between the
 * reactivation render and the manual-copy effect's setup: an OSC 52
 * arriving during that window used to be dispatched against the old
 * generation.
 */
export function shouldDispatchOsc52(
  isActive: boolean,
  registeredGeneration: number | null,
): boolean {
  if (!isActive) return false;
  if (registeredGeneration === null) return false;
  return true;
}
