import { useCallback, useEffect, useRef, useState } from 'react';
import type { Tab, Project } from '../api/types';
import * as api from '../api/client';
import TabCard from './TabCard';
import TerminalPane from './TerminalPane';
import EditorPane from './EditorPane';
import DiffPane from './DiffPane';
import MobileKeybar from './MobileKeybar';
import { useIsMobile } from '../hooks/useIsMobile';
import { useTouchDragReorder } from '../hooks/useTouchDragReorder';
import { Terminal as TerminalIcon, Bell, X, ChevronDown, TextSelect, ClipboardPaste } from 'lucide-react';
import { useSettings } from '../contexts/SettingsContext';
import type { Shortcut } from '../api/types';
import NotificationCenter from './NotificationCenter';
import { useEventsContext } from '../contexts/EventsContext';
import { generateTabName } from '../lib/utils';
import type { ToastItem } from '../contexts/EventsContext';

interface ProjectViewProps {
  project: Project;
  pendingTabId?: string | null;
  onPendingTabConsumed?: () => void;
  onNavigateToTab?: (tabId: string) => void;
}

type Mode = 'terminals' | 'editor' | 'diff';

export default function ProjectView({ project, pendingTabId, onPendingTabConsumed, onNavigateToTab }: ProjectViewProps) {
  const [mode, setMode] = useState<Mode>('terminals');
  const [modeDropdownOpen, setModeDropdownOpen] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [openTerminals, setOpenTerminals] = useState<Map<string, string>>(new Map());
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [tabTitles, setTabTitles] = useState<Map<string, string>>(new Map());
  const isMobile = useIsMobile();
  const { getSetting, setSetting } = useSettings();
  const terminalFontSize = getSetting<number>('terminal_font_size', 14);
  const terminalFontFamily = getSetting<string>('terminal_font_family', 'MonoplexNerd, Menlo, Monaco, "Courier New", monospace');
  const terminalThemeId = getSetting<string>('terminal_theme', 'catppuccin-latte');
  const editorFontSize = getSetting<number>('editor_font_size', 14);
  const editorFontFamily = getSetting<string>('editor_font_family', 'MonoplexNerd, Menlo, Monaco, "Courier New", monospace');
  const shortcuts = getSetting<Shortcut[]>('shortcuts', []).filter(t => t.enabled);
  const filePanelWidth = getSetting<number>('file_panel_width', 220);
  const handleFilePanelWidthChange = useCallback((width: number) => {
    setSetting('file_panel_width', width);
  }, [setSetting]);
  const sendDataFns = useRef<Map<string, (data: string) => void>>(new Map());
  const selectModeFns = useRef<Map<string, () => void>>(new Map());
  const pasteFns = useRef<Map<string, () => void>>(new Map());
  const pendingCommands = useRef<Map<string, string>>(new Map());
  const titlePersistTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const titleLastPersisted = useRef<Map<string, string>>(new Map());
  const persistTabTitle = useCallback((tabId: string, title: string) => {
    if (titleLastPersisted.current.get(tabId) === title) return;
    const existing = titlePersistTimers.current.get(tabId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      titlePersistTimers.current.delete(tabId);
      if (titleLastPersisted.current.get(tabId) === title) return;
      titleLastPersisted.current.set(tabId, title);
      api.setTabTitle(tabId, title).catch(() => {
        titleLastPersisted.current.delete(tabId);
      });
    }, 500);
    titlePersistTimers.current.set(tabId, timer);
  }, []);
  useEffect(() => () => {
    titlePersistTimers.current.forEach((t) => clearTimeout(t));
    titlePersistTimers.current.clear();
  }, []);
  const [activeModifier, setActiveModifier] = useState<'ctrl' | 'alt' | 'shift' | null>(null);
  const swipeStartX = useRef<number | null>(null);
  const tabDragId = useRef<string | null>(null);
  const tabDragOverId = useRef<string | null>(null);
  const [tabDropIndicator, setTabDropIndicator] = useState<{ id: string; position: 'before' | 'after' } | null>(null);
  const [notifOpen, setNotifOpen] = useState(false);
  const [bellShake, setBellShake] = useState(false);
  const { totalUnread, toasts, dismissToast, markRead, markTabNotificationsRead } = useEventsContext();
  const prevUnreadRef = useRef(totalUnread);

  // Bell shake when new unread arrives
  useEffect(() => {
    if (totalUnread > prevUnreadRef.current && !notifOpen) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setBellShake(true);
      const timer = setTimeout(() => setBellShake(false), 600);
      return () => clearTimeout(timer);
    }
    prevUnreadRef.current = totalUnread;
  }, [totalUnread, notifOpen]);

  // Mark notifications as read when switching to a tab
  useEffect(() => {
    if (activeTabId) markTabNotificationsRead(activeTabId);
  }, [activeTabId, markTabNotificationsRead]);

  // Persist last active tab per project.
  // Key off the project the active tab actually belongs to (derived from the
  // loaded tab list), not the current project.id. On a project switch this
  // component is reused (no key/remount), so this effect would otherwise fire
  // with a stale activeTabId — the previous project's tab — under the new
  // project.id, clobbering the destination project's saved tab and breaking
  // restoration in the reload effect below.
  useEffect(() => {
    if (!activeTabId) return;
    const activeTab = tabs.find(t => t.id === activeTabId);
    if (activeTab) localStorage.setItem(`gosok:lastTab:${activeTab.project_id}`, activeTabId);
  }, [activeTabId, tabs]);

  const loadTabs = useCallback(async () => {
    const list = await api.listTabs(project.id);
    setTabs(list || []);
    return list || [];
  }, [project.id]);

  useEffect(() => {
    // loadTabs depends on project.id, so this effect re-runs on project switch.
    // Its async continuations (loadTabs/startTab) may still resolve after the
    // switch; `cancelled` (flipped in cleanup) stops a stale run from applying
    // the previous project's target to the newly selected project.
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOpenTerminals(new Map());
    setActiveTabId(null);
    loadTabs().then((list) => {
      if (cancelled) return;
      setTabTitles(new Map(list.filter(t => t.title).map(t => [t.id, t.title])));
      // If navigating from a notification click, open that tab
      if (pendingTabId) {
        const pending = list.find((t: Tab) => t.id === pendingTabId);
        if (pending) {
          onPendingTabConsumed?.();
          setMode('terminals');
          if (pending.status?.session_id) {
            setOpenTerminals(new Map([[pending.id, pending.status.session_id]]));
            setActiveTabId(pending.id);
          } else {
            // Tab exists but not running — start it
            api.startTab(pending.id).then(st => {
              if (cancelled) return;
              if (st.session_id) {
                setOpenTerminals(new Map([[pending.id, st.session_id]]));
                setActiveTabId(pending.id);
              }
              loadTabs();
            });
          }
          return;
        }
      }
      // Always restore the last active tab for this project — even if it's
      // stopped (we start it back up). Only fall back to the first running tab
      // when there's no saved tab for this project.
      const lastTabId = localStorage.getItem(`gosok:lastTab:${project.id}`);
      const lastTab = lastTabId ? list.find((t: Tab) => t.id === lastTabId) : null;
      const target = lastTab ?? list.find((t: Tab) => t.status?.session_id);
      if (!target) return;
      if (target.status?.session_id) {
        setOpenTerminals(new Map([[target.id, target.status.session_id]]));
        setActiveTabId(target.id);
      } else {
        // Target isn't running — start it
        api.startTab(target.id).then(st => {
          if (cancelled) return;
          if (st.session_id) {
            setOpenTerminals(new Map([[target.id, st.session_id]]));
            setActiveTabId(target.id);
          }
          loadTabs();
        });
      }
    });
    return () => { cancelled = true; };
  }, [loadTabs]); // eslint-disable-line react-hooks/exhaustive-deps

  const openTerminal = (tabId: string, sessionId: string) => {
    setOpenTerminals((prev) => new Map(prev).set(tabId, sessionId));
    setActiveTabId(tabId);
  };

  const closeTerminal = (tabId: string) => {
    setOpenTerminals((prev) => {
      const next = new Map(prev);
      next.delete(tabId);
      return next;
    });
    setActiveTabId((prev) => {
      if (prev !== tabId) return prev;
      const remaining = [...openTerminals.keys()].filter((id) => id !== tabId);
      return remaining[0] ?? null;
    });
  };

  const handleStart = async (tabId: string) => {
    const st = await api.startTab(tabId);
    await loadTabs();
    if (st.session_id) openTerminal(tabId, st.session_id);
  };

  // Handle pendingTabId changes within the same project (no remount)
  useEffect(() => {
    if (!pendingTabId) return;
    const tab = tabs.find(t => t.id === pendingTabId);
    if (!tab) return;
    onPendingTabConsumed?.();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMode('terminals');
    if (openTerminals.has(pendingTabId)) {
      setActiveTabId(pendingTabId);
    } else if (tab.status?.session_id) {
      setOpenTerminals(prev => new Map(prev).set(tab.id, tab.status!.session_id!));
      setActiveTabId(tab.id);
    } else {
      handleStart(tab.id);
    }
  }, [pendingTabId]); // eslint-disable-line react-hooks/exhaustive-deps

  // eslint-disable-next-line react-hooks/preserve-manual-memoization
  const handleToastClick = useCallback((toast: ToastItem) => {
    dismissToast(toast.id);
    markRead(toast.notification.id);
    const tabId = toast.notification.tab_id;
    if (!tabId) return;
    const tab = tabs.find(t => t.id === tabId);
    if (!tab) {
      // Tab not in current project — delegate to parent for cross-project navigation
      onNavigateToTab?.(tabId);
      return;
    }
    setMode('terminals');
    if (openTerminals.has(tabId)) {
      setActiveTabId(tabId);
    } else if (tab.status?.session_id) {
      openTerminal(tabId, tab.status.session_id);
    } else {
      handleStart(tabId);
    }
  }, [tabs, openTerminals, dismissToast, markRead, onNavigateToTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleClose = async (tabId: string, isRunning: boolean) => {
    if (isRunning) await api.stopTab(tabId);
    await api.deleteTab(tabId);
    closeTerminal(tabId);
    const updatedTabs = await loadTabs();
    // If no active tab, activate a running tab or the first remaining tab
    if (activeTabId === tabId && updatedTabs && updatedTabs.length > 0) {
      const runningTab = updatedTabs.find(t => t.status?.session_id);
      const fallback = runningTab ?? updatedTabs[0];
      if (fallback.status?.session_id) {
        openTerminal(fallback.id, fallback.status.session_id);
      } else {
        // Don't set activeTabId without opening terminal —
        // it creates a dead state where the tab appears active but has no terminal,
        // and clicking it does nothing (TabCard ignores clicks on active tabs).
        setActiveTabId(null);
      }
    }
  };

  const handleOpenTerminal = (tab: Tab) => {
    if (!tab.status?.session_id) return;
    openTerminal(tab.id, tab.status.session_id);
  };

  const handleAddTab = async () => {
    const existingNames = new Set(tabs.map(t => t.name));
    const name = generateTabName(existingNames);
    const tab = await api.createTab(project.id, { name });
    await loadTabs();
    await handleStart(tab.id);
  };

  const handleAddShortcut = (sc: Shortcut) => {
    if (!activeTabId) return;
    const sendFn = sendDataFns.current.get(activeTabId);
    if (sendFn) {
      sendFn(sc.appendEnter ? sc.command + '\r' : sc.command);
    }
  };

  const handleTabReorder = useCallback((ids: string[]) => {
    setTabs(prev => ids.map(id => prev.find(x => x.id === id)!));
    api.reorderTabs(ids);
  }, []);

  const { getTouchHandlers: getTabTouchHandlers, draggingId: tabDraggingId } = useTouchDragReorder(tabs, handleTabReorder);

  const handleSwipeEnd = (endX: number) => {
    if (swipeStartX.current === null) return;
    const delta = endX - swipeStartX.current;
    swipeStartX.current = null;
    if (Math.abs(delta) < 80) return;

    const tabIds = tabs.map(t => t.id).filter(id => openTerminals.has(id));
    const idx = tabIds.indexOf(activeTabId ?? '');
    if (delta < 0 && idx < tabIds.length - 1) setActiveTabId(tabIds[idx + 1]);
    if (delta > 0 && idx > 0) setActiveTabId(tabIds[idx - 1]);
  };

  const hasTerminal = activeTabId !== null && openTerminals.has(activeTabId);

  return (
    <div className="flex flex-col h-full" style={{ background: 'transparent', position: 'relative' }} data-testid="project-view">
      <style>{`
        @keyframes bellShake {
          0%, 100% { transform: rotate(0deg); }
          15% { transform: rotate(14deg); }
          30% { transform: rotate(-12deg); }
          45% { transform: rotate(10deg); }
          60% { transform: rotate(-8deg); }
          75% { transform: rotate(4deg); }
        }
        @keyframes toastSlideIn {
          from { transform: translateX(100%); opacity: 0; }
          to { transform: translateX(0); opacity: 1; }
        }
        @keyframes toastSlideOut {
          from { transform: translateX(0); opacity: 1; }
          to { transform: translateX(100%); opacity: 0; }
        }
      `}</style>

      {/* Toasts */}
      {!notifOpen && toasts.length > 0 && (
        <div style={{
          position: 'fixed', top: '60px', right: '12px', zIndex: 300,
          display: 'flex', flexDirection: 'column', gap: '8px',
          maxWidth: isMobile ? 'calc(100% - 24px)' : '320px',
        }}>
          {toasts.map(toast => (
            <div
              key={toast.id}
              onClick={() => handleToastClick(toast)}
              style={{
                background: 'var(--ctp-rosewater)',
                border: '2px solid var(--brutal-ink)',
                borderRadius: '4px',
                padding: '10px 12px',
                boxShadow: '3px 3px 0 var(--brutal-ink)',
                cursor: toast.notification.tab_id ? 'pointer' : 'default',
                animation: 'toastSlideIn 0.2s ease-out',
                display: 'flex', alignItems: 'flex-start', gap: '8px',
              }}
            >
              <Bell size={14} color="var(--ctp-red)" style={{ marginTop: '2px', flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--ctp-text)' }}>
                  {toast.notification.title}
                </div>
                {toast.notification.body && (
                  <div style={{
                    fontSize: '0.6875rem', color: 'var(--ctp-subtext1)', marginTop: '2px',
                    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                  }}>
                    {toast.notification.body}
                  </div>
                )}
              </div>
              <button
                onClick={(e) => { e.stopPropagation(); dismissToast(toast.id); }}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--ctp-overlay1)', padding: 0, flexShrink: 0 }}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Header */}
      <div
        className="shrink-0 flex items-center gap-3"
        style={{ height: '52px', background: 'var(--ctp-base)', borderBottom: '2px solid var(--brutal-ink)', paddingLeft: isMobile ? '48px' : '16px', paddingRight: '8px' }}
      >
        {/* Mode switcher */}
        {isMobile ? (
          <div style={{ position: 'relative', flexShrink: 0 }}>
            <button
              onClick={() => setModeDropdownOpen(o => !o)}
              style={{
                height: '28px', padding: '0 8px 0 10px', borderRadius: '3px',
                border: '2px solid var(--brutal-ink)', cursor: 'pointer',
                fontSize: '0.75rem', fontWeight: 700,
                background: 'var(--ctp-base)', color: 'var(--ctp-text)',
                boxShadow: '2px 2px 0 var(--brutal-ink)',
                display: 'flex', alignItems: 'center', gap: '4px',
                letterSpacing: '0.03em', whiteSpace: 'nowrap',
              }}
            >
              {mode === 'terminals' ? 'Term' : mode === 'editor' ? 'Edit' : 'Diff'}
              <ChevronDown size={12} style={{ transition: 'transform 0.15s', transform: modeDropdownOpen ? 'rotate(180deg)' : undefined }} />
            </button>
            {modeDropdownOpen && (
              <>
                <div style={{ position: 'fixed', inset: 0, zIndex: 99 }} onClick={() => setModeDropdownOpen(false)} />
                <div style={{
                  position: 'absolute', top: '100%', left: 0, marginTop: '4px', zIndex: 100,
                  background: 'var(--ctp-base)', border: '2px solid var(--brutal-ink)', borderRadius: '3px',
                  boxShadow: '3px 3px 0 var(--brutal-ink)', overflow: 'hidden', minWidth: '100px',
                }}>
                  {(['terminals', 'editor', 'diff'] as Mode[]).map(m => (
                    <button
                      key={m}
                      onClick={() => { setMode(m); setModeDropdownOpen(false); }}
                      data-testid={`project-mode-${m}`}
                      style={{
                        display: 'block', width: '100%', padding: '6px 12px',
                        border: 'none', cursor: 'pointer', textAlign: 'left',
                        fontSize: '0.75rem', fontWeight: mode === m ? 700 : 400,
                        background: mode === m ? 'var(--ctp-crust)' : 'transparent',
                        color: mode === m ? 'var(--ctp-text)' : 'var(--ctp-overlay1)',
                        letterSpacing: '0.03em',
                      }}
                    >
                      {m === 'terminals' ? 'Term' : m === 'editor' ? 'Edit' : 'Diff'}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', background: 'var(--ctp-crust)', borderRadius: '3px', padding: '3px', gap: '2px', border: '2px solid var(--brutal-ink)', overflowX: 'auto', scrollbarWidth: 'none', flexShrink: 1, minWidth: 0 }}>
            {(['terminals', 'editor', 'diff'] as Mode[]).map(m => (
              <button
                key={m}
                onClick={() => setMode(m)}
                style={{
                  height: '24px', padding: '0 12px', borderRadius: '2px', flexShrink: 0,
                  border: mode === m ? '1px solid var(--brutal-ink)' : '1px solid transparent',
                  cursor: 'pointer', fontSize: '0.75rem', fontWeight: mode === m ? 700 : 400,
                  background: mode === m ? 'var(--ctp-base)' : 'transparent',
                  color: mode === m ? 'var(--ctp-text)' : 'var(--ctp-overlay1)',
                  boxShadow: mode === m ? '2px 2px 0 var(--brutal-ink)' : 'none',
                  transition: 'all 0.1s',
                  letterSpacing: '0.03em',
                  whiteSpace: 'nowrap',
                }}
                data-testid={`project-mode-${m}`}
              >
                {m === 'terminals' ? 'Terminals' : m === 'editor' ? 'Editor' : 'Diff'}
              </button>
            ))}
          </div>
        )}

        {/* Font size controls */}
        <div className="flex items-center gap-1" style={{ marginLeft: 'auto' }}>
          <button
            onClick={() => setSetting(mode === 'editor' ? 'editor_font_size' : 'terminal_font_size', Math.max(10, Math.round(((mode === 'editor' ? editorFontSize : terminalFontSize) - 0.5) * 10) / 10))}
            style={{
              width: '26px', height: '26px', borderRadius: '3px', border: '2px solid var(--brutal-ink)',
              background: 'var(--ctp-base)', cursor: 'pointer', color: 'var(--ctp-subtext1)', fontSize: '0.6875rem', fontWeight: 700,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              boxShadow: '2px 2px 0 var(--brutal-ink)',
            }}
            onMouseDown={e => { e.currentTarget.style.transform = 'translate(1px, 1px)'; e.currentTarget.style.boxShadow = '1px 1px 0 var(--brutal-ink)'; }}
            onMouseUp={e => { e.currentTarget.style.transform = ''; e.currentTarget.style.boxShadow = '2px 2px 0 var(--brutal-ink)'; }}
            title="Decrease font size"
          >
            A-
          </button>
          <button
            onClick={() => setSetting(mode === 'editor' ? 'editor_font_size' : 'terminal_font_size', Math.min(24, Math.round(((mode === 'editor' ? editorFontSize : terminalFontSize) + 0.5) * 10) / 10))}
            style={{
              width: '26px', height: '26px', borderRadius: '3px', border: '2px solid var(--brutal-ink)',
              background: 'var(--ctp-base)', cursor: 'pointer', color: 'var(--ctp-subtext1)', fontSize: '0.6875rem', fontWeight: 700,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              boxShadow: '2px 2px 0 var(--brutal-ink)',
            }}
            onMouseDown={e => { e.currentTarget.style.transform = 'translate(1px, 1px)'; e.currentTarget.style.boxShadow = '1px 1px 0 var(--brutal-ink)'; }}
            onMouseUp={e => { e.currentTarget.style.transform = ''; e.currentTarget.style.boxShadow = '2px 2px 0 var(--brutal-ink)'; }}
            title="Increase font size"
          >
            A+
          </button>
        </div>

        {/* Notification bell */}
        <button
          onClick={() => setNotifOpen(o => !o)}
          style={{
            flexShrink: 0,
            width: '28px', height: '28px',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            border: 'none', borderRadius: '50%',
            background: notifOpen ? 'var(--ctp-text)' : 'transparent',
            color: notifOpen ? 'var(--ctp-base)' : 'var(--ctp-subtext1)',
            cursor: 'pointer', position: 'relative',
            transition: 'background 0.15s, color 0.15s',
          }}
          onMouseEnter={e => { if (!notifOpen) e.currentTarget.style.background = 'var(--ctp-crust)'; }}
          onMouseLeave={e => { if (!notifOpen) e.currentTarget.style.background = 'transparent'; }}
          title="Notifications"
          data-testid="notification-bell"
        >
          <Bell size={16} style={bellShake ? { animation: 'bellShake 0.6s ease-in-out' } : undefined} />
          {totalUnread > 0 && (
            <span style={{
              position: 'absolute', top: '1px', right: '1px',
              minWidth: '14px', height: '14px', borderRadius: '7px',
              background: 'var(--ctp-maroon)', color: 'var(--on-accent)', fontSize: '0.5625rem',
              fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center',
              padding: '0 3px', lineHeight: 1,
              border: '2px solid var(--ctp-base)',
            }}>
              {totalUnread > 99 ? '99+' : totalUnread}
            </span>
          )}
        </button>
      </div>

      {/* Tab bar */}
      {mode === 'terminals' && <div
        className="shrink-0 flex items-end"
        style={{
          height: '38px', borderBottom: '2px solid var(--brutal-ink)',
          background: 'var(--ctp-crust)', overflowX: 'auto', scrollbarWidth: 'none',
        }}
      >
        {tabs.map((t) => (
          <div
            key={t.id}
            draggable
            onDragStart={() => { tabDragId.current = t.id; }}
            onDragOver={(e) => {
              e.preventDefault();
              tabDragOverId.current = t.id;
              if (tabDragId.current === t.id) { setTabDropIndicator(null); return; }
              const rect = e.currentTarget.getBoundingClientRect();
              const midX = rect.left + rect.width / 2;
              setTabDropIndicator({ id: t.id, position: e.clientX < midX ? 'before' : 'after' });
            }}
            onDragLeave={() => { if (tabDropIndicator?.id === t.id) setTabDropIndicator(null); }}
            onDrop={() => {
              const pos = tabDropIndicator;
              setTabDropIndicator(null);
              if (!tabDragId.current || tabDragId.current === t.id || !pos) return;
              const ids = tabs.map(x => x.id);
              const from = ids.indexOf(tabDragId.current);
              ids.splice(from, 1);
              let to = ids.indexOf(t.id);
              if (pos.position === 'after') to += 1;
              ids.splice(to, 0, tabDragId.current);
              tabDragId.current = null;
              tabDragOverId.current = null;
              handleTabReorder(ids);
            }}
            onDragEnd={() => { tabDragId.current = null; tabDragOverId.current = null; setTabDropIndicator(null); }}
            {...getTabTouchHandlers(t.id)}
            style={{ display: 'flex', ...(tabDraggingId === t.id ? { opacity: 0.5, transform: 'scale(0.95)' } : {}), transition: 'all 0.1s' }}
          >
            <TabCard
              tab={t}
              isActive={activeTabId === t.id}
              isOpen={openTerminals.has(t.id)}
              dropIndicator={tabDropIndicator?.id === t.id ? tabDropIndicator.position : null}
              onStart={() => handleStart(t.id)}
              onFocus={() => setActiveTabId(t.id)}
              onOpenTerminal={() => handleOpenTerminal(t)}
              onClose={(isRunning) => handleClose(t.id, isRunning)}
            />
          </div>
        ))}
        {/* New shell tab */}
        <button
          onClick={() => handleAddTab()}
          style={{
            height: '24px', padding: '0 9px', flexShrink: 0, alignSelf: 'center', marginLeft: '6px',
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px',
            border: '2px solid var(--brutal-ink)', borderRadius: '3px',
            background: 'var(--ctp-sapphire)', cursor: 'pointer',
            color: 'var(--on-accent)', fontSize: '0.6875rem', fontWeight: 700,
            boxShadow: '2px 2px 0 var(--brutal-ink)',
            transition: 'all 0.1s',
          }}
          onMouseEnter={e => { e.currentTarget.style.transform = 'translate(-1px, -1px)'; e.currentTarget.style.boxShadow = '3px 3px 0 var(--brutal-ink)'; }}
          onMouseLeave={e => { e.currentTarget.style.transform = ''; e.currentTarget.style.boxShadow = '2px 2px 0 var(--brutal-ink)'; }}
          onMouseDown={e => { e.currentTarget.style.transform = 'translate(1px, 1px)'; e.currentTarget.style.boxShadow = '1px 1px 0 var(--brutal-ink)'; }}
          onMouseUp={e => { e.currentTarget.style.transform = 'translate(-1px, -1px)'; e.currentTarget.style.boxShadow = '3px 3px 0 var(--brutal-ink)'; }}
          title="New shell tab"
          data-testid="project-add-tab"
        >
          <span style={{ fontSize: '0.875rem', lineHeight: 1 }}>+</span> Shell
        </button>

      </div>}

      {/* Active tab description (dynamic terminal title) + mobile select button */}
      {mode === 'terminals' && activeTabId && (tabTitles.get(activeTabId) || isMobile) && (
        <div
          className="shrink-0"
          style={{
            padding: '4px 12px',
            borderBottom: '2px solid var(--ctp-surface1)',
            background: 'var(--ctp-mantle)',
            fontSize: '0.6875rem',
            color: 'var(--ctp-subtext0)',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
            {tabTitles.get(activeTabId) ?? ''}
          </span>
        </div>
      )}

      {/* Shortcut bar */}
      {mode === 'terminals' && shortcuts.length > 0 && activeTabId && openTerminals.has(activeTabId) && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: '6px',
          padding: '5px 10px', borderBottom: '2px solid var(--ctp-surface1)',
          background: 'var(--ctp-crust)', overflowX: 'auto', scrollbarWidth: 'none', flexShrink: 0,
        }}>
          {isMobile && (
            <>
              <button
                onClick={() => { if (activeTabId) selectModeFns.current.get(activeTabId)?.(); }}
                style={{
                  height: '22px', padding: '0 10px', flexShrink: 0,
                  display: 'flex', alignItems: 'center', gap: '3px',
                  borderRadius: '3px', border: '1px solid var(--ctp-surface1)',
                  background: 'var(--ctp-base)', cursor: 'pointer',
                  color: 'var(--ctp-subtext1)', fontSize: '0.6875rem', fontWeight: 600,
                }}
                onMouseEnter={e => { e.currentTarget.style.background = 'var(--ctp-surface0)'; e.currentTarget.style.borderColor = 'var(--brutal-ink)'; e.currentTarget.style.color = 'var(--ctp-text)'; }}
                onMouseLeave={e => { e.currentTarget.style.background = 'var(--ctp-base)'; e.currentTarget.style.borderColor = 'var(--ctp-surface1)'; e.currentTarget.style.color = 'var(--ctp-subtext1)'; }}
              >
                <TextSelect size={12} />
                Select
              </button>
              <button
                onClick={() => { if (activeTabId) pasteFns.current.get(activeTabId)?.(); }}
                style={{
                  height: '22px', padding: '0 10px', flexShrink: 0,
                  display: 'flex', alignItems: 'center', gap: '3px',
                  borderRadius: '3px', border: '1px solid var(--ctp-surface1)',
                  background: 'var(--ctp-base)', cursor: 'pointer',
                  color: 'var(--ctp-subtext1)', fontSize: '0.6875rem', fontWeight: 600,
                }}
                onMouseEnter={e => { e.currentTarget.style.background = 'var(--ctp-surface0)'; e.currentTarget.style.borderColor = 'var(--brutal-ink)'; e.currentTarget.style.color = 'var(--ctp-text)'; }}
                onMouseLeave={e => { e.currentTarget.style.background = 'var(--ctp-base)'; e.currentTarget.style.borderColor = 'var(--ctp-surface1)'; e.currentTarget.style.color = 'var(--ctp-subtext1)'; }}
              >
                <ClipboardPaste size={12} />
                Paste
              </button>
            </>
          )}
          {shortcuts.map((sc, i) => (
            <button
              key={i}
              onClick={() => handleAddShortcut(sc)}
              style={{
                height: '22px', padding: '0 10px', flexShrink: 0,
                display: 'flex', alignItems: 'center',
                borderRadius: '3px', border: '1px solid var(--ctp-surface1)',
                background: 'var(--ctp-base)', cursor: 'pointer',
                color: 'var(--ctp-subtext1)', fontSize: '0.6875rem', fontWeight: 500,
              }}
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--ctp-surface0)'; e.currentTarget.style.borderColor = 'var(--brutal-ink)'; e.currentTarget.style.color = 'var(--ctp-text)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'var(--ctp-base)'; e.currentTarget.style.borderColor = 'var(--ctp-surface1)'; e.currentTarget.style.color = 'var(--ctp-subtext1)'; }}
              title={sc.label}
            >
              {sc.label}
            </button>
          ))}
        </div>
      )}

      {/* Mode panes — stacked via absolute positioning to keep terminal layout alive */}
      <div className="flex-1 min-h-0 relative z-0">
        {/* Editor mode — always mounted to preserve state */}
        <div className="absolute inset-0" style={{
          zIndex: mode === 'editor' ? 2 : 1,
          visibility: mode === 'editor' ? 'visible' : 'hidden',
          pointerEvents: mode === 'editor' ? 'auto' : 'none',
          ...(mode !== 'editor' && { clipPath: 'inset(100%)' }),
        }}>
          <EditorPane rootPath={project.path} fontSize={editorFontSize} fontFamily={editorFontFamily} filePanelWidth={filePanelWidth} onFilePanelWidthChange={handleFilePanelWidthChange} visible={mode === 'editor'} />
        </div>

        {/* Diff mode — always mounted to preserve state */}
        <div className="absolute inset-0" style={{
          zIndex: mode === 'diff' ? 2 : 1,
          visibility: mode === 'diff' ? 'visible' : 'hidden',
          pointerEvents: mode === 'diff' ? 'auto' : 'none',
          ...(mode !== 'diff' && { clipPath: 'inset(100%)' }),
        }}>
          <DiffPane projectId={project.id} fontSize={editorFontSize} fontFamily={editorFontFamily} filePanelWidth={filePanelWidth} onFilePanelWidthChange={handleFilePanelWidthChange} />
        </div>

        {/* Terminal area */}
        <div
          className="absolute inset-0"
          style={{
            zIndex: mode === 'terminals' ? 2 : 0,
            visibility: mode === 'terminals' ? 'visible' : 'hidden',
            pointerEvents: mode === 'terminals' ? 'auto' : 'none',
            background: 'var(--ctp-base)',
          }}
          onTouchStart={(e) => { swipeStartX.current = e.touches[0].clientX; }}
          onTouchEnd={(e) => handleSwipeEnd(e.changedTouches[0].clientX)}
        >
        {[...openTerminals.entries()].map(([tabId, sessionId]) => (
          <div
            key={tabId}
            style={{
              position: 'absolute', inset: 0,
              opacity: tabId === activeTabId ? 1 : 0,
              pointerEvents: tabId === activeTabId ? 'auto' : 'none',
            }}
          >
            <TerminalPane
              key={sessionId}
              tabId={tabId}
              activeTabId={activeTabId}
              wsUrl={`/api/ws/sessions/${sessionId}/terminal`}
              fontSize={terminalFontSize}
              fontFamily={terminalFontFamily}
              themeId={terminalThemeId}
              visible={mode === 'terminals' && tabId === activeTabId}
              onTitleChange={(title) => {
                setTabTitles((prev) => new Map(prev).set(tabId, title));
                persistTabTitle(tabId, title);
              }}
              onSendDataReady={(fn) => {
                sendDataFns.current.set(tabId, fn);
                const cmd = pendingCommands.current.get(tabId);
                if (cmd) {
                  pendingCommands.current.delete(tabId);
                  setTimeout(() => fn(cmd + '\r'), 600);
                }
              }}
              onSelectModeReady={(fn) => { selectModeFns.current.set(tabId, fn); }}
              onPasteReady={(fn) => { pasteFns.current.set(tabId, fn); }}
              activeModifier={tabId === activeTabId ? activeModifier : null}
              onModifierUsed={() => setActiveModifier(null)}
            />
          </div>
        ))}

        {/* Empty state */}
        {!hasTerminal && (
          <div className="absolute inset-0 flex flex-col items-center justify-center" style={{ background: 'transparent' }}>
            <div style={{ border: '2px solid var(--ctp-surface1)', borderRadius: '4px', padding: '16px', marginBottom: '12px', background: 'var(--ctp-base)' }}>
              <TerminalIcon style={{ width: '36px', height: '36px', color: 'var(--ctp-surface1)' }} />
            </div>
            <p style={{ fontSize: '0.8125rem', color: 'var(--ctp-subtext1)', fontWeight: 700 }}>
              {tabs.length === 0 ? 'Open a new tab to get started' : 'Click a tab to open a terminal'}
            </p>
            {tabs.length === 0 && (
              <button
                onClick={() => handleAddTab()}
                style={{
                  marginTop: '14px', padding: '7px 20px', borderRadius: '3px', cursor: 'pointer',
                  background: 'var(--ctp-sapphire)', color: 'var(--on-accent)',
                  border: '2px solid var(--brutal-ink)', fontSize: '0.781rem', fontWeight: 700,
                  boxShadow: '3px 3px 0 var(--brutal-ink)',
                }}
                onMouseDown={e => { e.currentTarget.style.transform = 'translate(2px, 2px)'; e.currentTarget.style.boxShadow = '1px 1px 0 var(--brutal-ink)'; }}
                onMouseUp={e => { e.currentTarget.style.transform = ''; e.currentTarget.style.boxShadow = '3px 3px 0 var(--brutal-ink)'; }}
              >
                + New Tab
              </button>
            )}
          </div>
        )}
        </div>
      </div>

      {/* Mobile special keys toolbar — sits in normal flex flow so it stays above the keyboard */}
      {isMobile && mode === 'terminals' && activeTabId && openTerminals.has(activeTabId) && (
        <MobileKeybar
          onSendData={(data) => {
            if (activeTabId) sendDataFns.current.get(activeTabId)?.(data);
          }}
          modifier={activeModifier}
          onModifierChange={setActiveModifier}
        />
      )}

      <NotificationCenter
        open={notifOpen}
        onClose={() => setNotifOpen(false)}
        onNavigateTab={(tabId: string) => {
          const tab = tabs.find(t => t.id === tabId);
          if (!tab) {
            onNavigateToTab?.(tabId);
            return;
          }
          setMode('terminals');
          if (openTerminals.has(tabId)) {
            setActiveTabId(tabId);
          } else if (tab.status?.session_id) {
            openTerminal(tabId, tab.status.session_id);
          } else {
            handleStart(tabId);
          }
        }}
        isMobile={isMobile}
      />

    </div>
  );
}
