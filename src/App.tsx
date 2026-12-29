import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  BookOpen,
  Cpu,
  Download,
  FileText,
  FolderOpen,
  Home,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Scissors,
  Search,
  Settings,
  Sun,
  Trash,
  Type,
  X,
} from 'kubai-icons-react/line';
import { FloatingPill, type InputCondition, type PillController } from './components/FloatingPill';
import { LiquidCopyButton } from './components/LiquidCopyButton';
import { LiquidMorphButton } from './components/LiquidMorphButton';
import { MiniCalendar, toIsoDate } from './components/MiniCalendar';
import {
  SettingsModal,
  type AppSettings,
  type SettingsTab,
  type ThemeSetting,
} from './components/SettingsModal';
import { SpringMenu, type MenuOption } from './components/SpringMenu';
import { VoiceStageWave } from './components/VoiceStageWave';
import { WelcomeModal } from './components/WelcomeModal';
import { useSpringNavIndicator } from './lib/useSpringIndicator';
import {
  deleteEngineModel,
  downloadEngineModel,
  extractEditCorrections,
  getEngineStatus,
  hideMainWindow,
  importModelFolder,
  isTauriRuntime,
  listMicrophones,
  loadEngineModel,
  mapKeyboardEventToHotkey,
  positionPillWindow,
  sendWebviewHotkeyEvent,
  sendWebviewHotkeyKey,
  setAppFocusTarget,
  setEngineGpuAcceleration,
  setHotkeyLockEnabled,
  setHotkeyMode,
  setLaunchAtLogin,
  setLearnFromEdits,
  type DownloadProgress,
  type EngineStatus,
  type LearnedCorrection,
  type SnippetItem,
} from './lib/tauriBridge';

type InAppField = 'scratchpad' | 'search' | 'dictionary' | 'snippet-trigger' | 'snippet-expansion' | 'onboarding';

type MainView = 'home' | 'dictionary' | 'snippets' | 'style' | 'scratchpad';
type AppTarget = 'Mail' | 'Chat' | 'Notes' | 'Code';
type ToneKind = 'Formal' | 'Natural' | 'Brief';

interface TranscriptEntry {
  id: number;
  app: string;
  time: string;
  isoDate?: string;
  day: string;
  raw: string;
}

const TONE_OPTIONS: MenuOption[] = [
  { value: 'Formal', label: 'Formal' },
  { value: 'Natural', label: 'Natural' },
  { value: 'Brief', label: 'Brief' },
];

const TONE_PREVIEW: Record<ToneKind, string> = {
  Formal: 'Hello, are you available Friday at 3 pm to review the release checklist?',
  Natural: 'Hey, free Friday at 3 to go over the release checklist?',
  Brief: 'Friday 3 pm, release checklist?',
};

const APPS: AppTarget[] = ['Mail', 'Chat', 'Notes', 'Code'];
const WEEK_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

function shouldLowercaseFirst(text: string): boolean {
  if (!text) return false;
  const first = text[0];
  if (first !== first.toUpperCase() || first === first.toLowerCase()) return false;
  if (text.length === 1) return first !== 'I';
  const second = text[1];
  if (first === 'I' && (second === ' ' || second === "'" || second === '\u2019')) return false;
  return second === second.toLowerCase() && second !== second.toUpperCase();
}

function adaptIncomingForContext(rawIncoming: string, before: string, after: string): string {
  let text = rawIncoming.trim();
  if (!text) return '';

  // Scan backwards skipping only horizontal whitespace (spaces/tabs); stop at newlines
  const sigBeforeMatch = before.match(/([^\t ])[ \t]*$/);
  const sigBefore = sigBeforeMatch ? sigBeforeMatch[1] : null;
  const midSentenceBefore =
    sigBefore !== null &&
    sigBefore !== '\n' &&
    sigBefore !== '\r' &&
    !/[.!?。！？]/.test(sigBefore) &&
    /[\p{L}\p{N},;:\-\u2014\u2013([{"'\u201C\u2018/]/u.test(sigBefore);

  const sigAfterMatch = after.match(/^[ \t]*([^\t ])/);
  const sigAfter = sigAfterMatch ? sigAfterMatch[1] : null;
  const continuesAfter =
    sigAfter !== null &&
    sigAfter !== '\n' &&
    sigAfter !== '\r' &&
    ((sigAfter === sigAfter.toLowerCase() && sigAfter !== sigAfter.toUpperCase()) ||
      /[,.;:?!)\]}\-'"]/.test(sigAfter));

  if (midSentenceBefore && shouldLowercaseFirst(text)) {
    text = text[0].toLowerCase() + text.slice(1);
  }

  const endsSinglePeriod = text.endsWith('.') && !text.endsWith('..');
  const trimmedEnd = text.replace(/[.!?]+$/, '');
  const hasInternalBreak =
    trimmedEnd.includes('. ') || trimmedEnd.includes('? ') || trimmedEnd.includes('! ');
  if (endsSinglePeriod && (continuesAfter || (midSentenceBefore && !hasInternalBreak))) {
    text = text.slice(0, -1);
  }

  return text;
}

function insertTextSmart(
  prev: string,
  incoming: string,
  start: number | null,
  end: number | null,
): { next: string; caret: number } {
  const s =
    start !== null && end !== null && start >= 0 && end >= start && end <= prev.length
      ? start
      : prev.length;
  const e =
    start !== null && end !== null && start >= 0 && end >= start && end <= prev.length
      ? end
      : prev.length;

  const before = prev.slice(0, s);
  const after = prev.slice(e);
  const adapted = adaptIncomingForContext(incoming, before, after);
  if (!adapted) return { next: prev, caret: s };

  const startsAttachingPunct = /^[.,?!;:)\]}]/.test(adapted);
  const needsLeadSpace =
    !startsAttachingPunct &&
    before.length > 0 &&
    !/\s$/.test(before) &&
    !/[([{"'/\\\u2018\u201C]$/.test(before);
  const needsTrailSpace =
    after.length > 0 && !/^\s/.test(after) && !/^[.,?!;:)\]}"'\u2019\u201D]/.test(after);
  const ins = (needsLeadSpace ? ' ' : '') + adapted + (needsTrailSpace ? ' ' : '');
  return {
    next: before + ins + after,
    caret: s + (needsLeadSpace ? 1 : 0) + adapted.length,
  };
}

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'system',
  hotkey: 'Right Ctrl + Right Shift',
  hotkeyVk: 0xa3,
  hotkeyVk2: 0xa1,
  lockEnabled: true,
  pillPos: 'bottom',
  launchAtLogin: true,
  microphone: 'Auto-detect',
  microphoneOnly: true,
  muteMedia: true,
  cues: true,
  languages: ['Auto-detect'],
  saveHistory: true,
  removeFillers: true,
  spokenCorrections: false,
  smartPunctuation: true,
  gpuAcceleration: false,
  learnFromEdits: true,
};

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw) as T;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

const cleanTranscript = (raw: string) =>
  raw
    .replace(/~[^~]+~\s?/g, '')
    .replace(/\s+([,.?!])/g, '$1')
    .trim();

const wordCount = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);

function shortModelLabel(model: string): string {
  const m = (model || '').trim();
  if (!m) return 'Local model';
  if (/^cohere transcribe 2\.0 nano$/i.test(m)) return 'Cohere Nano';
  return m;
}

function getWeekNumber(d: Date): number {
  const copy = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = copy.getUTCDay() || 7;
  copy.setUTCDate(copy.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(copy.getUTCFullYear(), 0, 1));
  return Math.ceil(((copy.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

function formatDayHeading(iso: string, todayIso: string): string {
  if (iso === todayIso) {
    const d = new Date(`${iso}T12:00:00`);
    return `Today, ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
  }
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

function computeStreak(activeDates: Set<string>, today: Date): number {
  let streak = 0;
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  while (activeDates.has(toIsoDate(cursor))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

function getCurrentWeekIsos(today: Date): string[] {
  const offset = (today.getDay() + 6) % 7; // Monday = 0
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
    return toIsoDate(d);
  });
}

function formatMinutesSaved(words: number): string {
  // Average typing ~40 WPM vs speaking ~145 WPM -> ~0.018 min saved per word
  const mins = Math.round(words * (1 / 40 - 1 / 145));
  if (mins < 1) return words > 0 ? '<1 min' : '0 min';
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function applyThemeAtomic(theme: ThemeSetting) {
  const root = document.documentElement;
  root.classList.add('no-trans');
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
  void root.offsetHeight;
  requestAnimationFrame(() => root.classList.remove('no-trans'));
}

function resolveIsDark(theme: ThemeSetting): boolean {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function App() {
  const isNative = isTauriRuntime();
  const pillRef = useRef<PillController>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const dictInputRef = useRef<HTMLInputElement>(null);
  const snipTrigRef = useRef<HTMLInputElement>(null);
  const snipExpRef = useRef<HTMLInputElement>(null);
  const scratchRef = useRef<HTMLTextAreaElement>(null);
  const viewRef = useRef<MainView>('home');
  const focusedFieldRef = useRef<InAppField | null>(null);
  const liveLevelRef = useRef<number>(0);
  const nextIdRef = useRef(Date.now());

  const [todayIso, setTodayIso] = useState<string>(() => toIsoDate(new Date()));
  useEffect(() => {
    const syncDay = () => {
      const next = toIsoDate(new Date());
      setTodayIso((prev) => (prev === next ? prev : next));
    };
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
    const timer = window.setTimeout(syncDay, Math.max(1000, nextMidnight.getTime() - now.getTime()));
    window.addEventListener('focus', syncDay);
    document.addEventListener('visibilitychange', syncDay);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', syncDay);
      document.removeEventListener('visibilitychange', syncDay);
    };
  }, [todayIso]);
  const today = useMemo(() => new Date(`${todayIso}T12:00:00`), [todayIso]);
  const currentWeekIsos = useMemo(() => getCurrentWeekIsos(today), [today]);
  const todayMonthDay = useMemo(
    () => today.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    [today],
  );
  const todayWeekday = useMemo(
    () => today.toLocaleDateString('en-US', { weekday: 'short' }),
    [today],
  );
  const weekNum = useMemo(() => getWeekNumber(today), [today]);

  const [view, setView] = useState<MainView>('home');
  viewRef.current = view;
  const [leftOpen, setLeftOpen] = useState<boolean>(true);
  const [rightOpen, setRightOpen] = useState<boolean>(true);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('general');
  const [welcomeOpen, setWelcomeOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('ducttape:onboarding_done') !== '1';
    } catch {
      return false;
    }
  });
  const [lastOnboardingTranscript, setLastOnboardingTranscript] = useState<{
    id: number;
    text: string;
  } | null>(null);

  const [settings, setSettings] = useState<AppSettings>(() => {
    const merged: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...readStorage<Partial<AppSettings>>('ducttape:settings', {}),
    };
    // Upgrade legacy side-agnostic "Ctrl + Shift" (1 + 2) to exact Right Ctrl + Right Shift (0xA3 + 0xA1)
    if (merged.hotkey === 'Ctrl + Shift' && merged.hotkeyVk === 1 && merged.hotkeyVk2 === 2) {
      merged.hotkey = 'Right Ctrl + Right Shift';
      merged.hotkeyVk = 0xa3;
      merged.hotkeyVk2 = 0xa1;
    }
    return merged;
  });
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;

  const [isDark, setIsDark] = useState<boolean>(() => resolveIsDark(settings.theme));
  const [inputCond] = useState<InputCondition>('speech');

  const [livePillMode, setLivePillMode] = useState<string>('hidden');
  const [focusedField, setFocusedField] = useState<InAppField | null>(null);
  const [scratchPulse, setScratchPulse] = useState(false);
  const scratchPulseTimerRef = useRef<number>(0);

  const [history, setHistory] = useState<TranscriptEntry[]>(() =>
    readStorage<TranscriptEntry[]>('ducttape:history', []),
  );
  const [exitingIds, setExitingIds] = useState<Set<number>>(() => new Set());
  const [restoredId, setRestoredId] = useState<number | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [search, setSearch] = useState('');

  const [dictionary, setDictionary] = useState<string[]>(() =>
    readStorage<string[]>('ducttape:dictionary', []),
  );
  const [dictInput, setDictInput] = useState('');

  const [snippets, setSnippets] = useState<SnippetItem[]>(() =>
    readStorage<SnippetItem[]>('ducttape:snippets', []),
  );
  const [learnedCorrections, setLearnedCorrections] = useState<SnippetItem[]>(() =>
    readStorage<SnippetItem[]>('ducttape:learned', []),
  );
  const [snipTrig, setSnipTrig] = useState('');
  const [snipExp, setSnipExp] = useState('');
  const scratchWatchRef = useRef<{ text: string; at: number } | null>(null);
  const scratchLearnTimerRef = useRef<number>(0);

  const [appStyles, setAppStyles] = useState<Record<AppTarget, ToneKind>>(() =>
    readStorage<Record<AppTarget, ToneKind>>('ducttape:styles', {
      Mail: 'Formal',
      Chat: 'Natural',
      Notes: 'Natural',
      Code: 'Brief',
    }),
  );
  const [previewApp, setPreviewApp] = useState<AppTarget>('Mail');
  const [scratch, setScratch] = useState<string>(() => readStorage<string>('ducttape:scratch', ''));

  const [microphones, setMicrophones] = useState<string[]>(['Auto-detect']);
  const [engine, setEngine] = useState<EngineStatus>(() => {
    const cached = readStorage<Partial<EngineStatus>>('ducttape:engine_cache', {});
    return {
      model: cached.model || 'Cohere Transcribe 2.0 Nano',
      repo: cached.repo || 'AugmentedHearing/cohere-transcribe-2.0-nano-onnx',
      provider: cached.provider || 'CPUExecutionProvider',
      model_dir: cached.model_dir || '',
      downloaded: Boolean(cached.downloaded),
      loaded: false,
      size_mb: cached.size_mb || 0,
    };
  });
  const [engineBusy, setEngineBusy] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);

  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(null);
  const toastTimerRef = useRef<number>(0);
  const restoreTimerRef = useRef<number>(0);
  const deleteTimersRef = useRef<Map<number, number>>(new Map());

  const { indicatorRef: navPillRef, registerItem: registerNav } = useSpringNavIndicator(
    view,
    leftOpen,
  );

  const openSettings = useCallback((tab: SettingsTab = 'general') => {
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  }, []);

  const updateSetting = useCallback(
    <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
      setSettings((prev) => ({ ...prev, [key]: value }));
    },
    [],
  );

  // Persist user state locally
  useEffect(() => {
    try {
      localStorage.setItem('ducttape:settings', JSON.stringify(settings));
    } catch {
      // ignore
    }
  }, [settings]);

  useEffect(() => {
    try {
      localStorage.setItem('ducttape:history', JSON.stringify(history));
    } catch {
      // ignore
    }
  }, [history]);

  useEffect(() => {
    try {
      localStorage.setItem('ducttape:dictionary', JSON.stringify(dictionary));
    } catch {
      // ignore
    }
  }, [dictionary]);

  useEffect(() => {
    try {
      localStorage.setItem('ducttape:snippets', JSON.stringify(snippets));
    } catch {
      // ignore
    }
  }, [snippets]);

  useEffect(() => {
    try {
      localStorage.setItem('ducttape:learned', JSON.stringify(learnedCorrections));
    } catch {
      // ignore
    }
  }, [learnedCorrections]);

  const mergeLearnedCorrections = useCallback((pairs: LearnedCorrection[]) => {
    if (!pairs.length) return;
    setLearnedCorrections((prev) => {
      const next = [...prev];
      let changed = false;
      for (const pair of pairs) {
        const trig = pair.trigger.trim();
        const exp = pair.expansion.trim();
        if (!trig || !exp || trig === exp) continue;
        const low = trig.toLowerCase();
        const existingIdx = next.findIndex((x) => x.trigger.toLowerCase() === low);
        if (existingIdx >= 0) {
          if (next[existingIdx].expansion !== exp) {
            next[existingIdx] = { ...next[existingIdx], trigger: trig, expansion: exp };
            changed = true;
          }
        } else {
          next.unshift({
            id: `learned-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            trigger: trig,
            expansion: exp,
          });
          changed = true;
        }
      }
      return changed ? next.slice(0, 120) : prev;
    });
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem('ducttape:styles', JSON.stringify(appStyles));
    } catch {
      // ignore
    }
  }, [appStyles]);

  useEffect(() => {
    try {
      localStorage.setItem('ducttape:scratch', JSON.stringify(scratch));
    } catch {
      // ignore
    }
  }, [scratch]);

  useEffect(() => {
    applyThemeAtomic(settings.theme);
    setIsDark(resolveIsDark(settings.theme));
  }, [settings.theme]);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (settings.theme === 'system') setIsDark(mq.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [settings.theme]);

  useEffect(() => {
    try {
      localStorage.setItem(
        'ducttape:engine_cache',
        JSON.stringify({
          model: engine.model,
          repo: engine.repo,
          provider: engine.provider,
          model_dir: engine.model_dir,
          downloaded: engine.downloaded,
          size_mb: engine.size_mb,
        }),
      );
    } catch {
      // ignore
    }
  }, [engine.model, engine.repo, engine.provider, engine.model_dir, engine.downloaded, engine.size_mb]);

  useEffect(() => {
    void listMicrophones().then(setMicrophones);
    void getEngineStatus().then(setEngine);
  }, []);

  // Sync GPU acceleration preference to the local speech engine
  const gpuSyncInitRef = useRef(false);
  useEffect(() => {
    if (!gpuSyncInitRef.current) {
      gpuSyncInitRef.current = true;
      if (!settings.gpuAcceleration) return;
    }
    void setEngineGpuAcceleration(settings.gpuAcceleration)
      .then(setEngine)
      .catch(() => {
        // Fallback to CPU silently if worker is unavailable
      });
  }, [settings.gpuAcceleration]);

  // Persist & broadcast live config to the transparent pill overlay (never resets active hotkey or moves pill HWND!)
  useEffect(() => {
    const effectiveLanguage =
      settings.languages.length === 1 ? settings.languages[0] : 'Auto-detect';

    // Combine user snippets (highest priority) + silently auto-learned corrections
    const seenTriggers = new Set(snippets.map((s) => s.trigger.trim().toLowerCase()));
    const combinedSnippets = settings.learnFromEdits
      ? [...snippets, ...learnedCorrections.filter((l) => !seenTriggers.has(l.trigger.trim().toLowerCase()))]
      : snippets;

    const synced = {
      hotkey: settings.hotkey,
      hotkeyVk: settings.hotkeyVk,
      hotkeyVk2: settings.hotkeyVk2,
      lockEnabled: settings.lockEnabled,
      pillPos: settings.pillPos,
      microphone: settings.microphone,
      microphoneOnly: settings.microphoneOnly,
      muteMedia: settings.muteMedia,
      cues: settings.cues,
      language: effectiveLanguage,
      languages: settings.languages,
      appStyles,
      removeFillers: settings.removeFillers,
      spokenCorrections: false,
      smartPunctuation: settings.smartPunctuation,
      gpuAcceleration: settings.gpuAcceleration,
      learnFromEdits: settings.learnFromEdits,
      dictionary,
      snippets: combinedSnippets,
    };
    try {
      localStorage.setItem('ducttape:config', JSON.stringify(synced));
    } catch {
      // ignore
    }

    if (!isNative) return;
    void import('@tauri-apps/api/event').then(({ emit }) => emit('ducttape:config', synced));
  }, [isNative, settings, appStyles, dictionary, snippets, learnedCorrections]);

  // Tightly-scoped native side-effects (prevents unrelated setting/learning updates from
  // resetting an active hotkey hold or resizing/moving the pill HWND on the main thread).
  useEffect(() => {
    if (!isNative) return;
    void setHotkeyMode(settings.hotkey, settings.hotkeyVk, settings.hotkeyVk2);
  }, [isNative, settings.hotkey, settings.hotkeyVk, settings.hotkeyVk2]);

  useEffect(() => {
    if (!isNative) return;
    void setHotkeyLockEnabled(settings.lockEnabled);
  }, [isNative, settings.lockEnabled]);

  useEffect(() => {
    if (!isNative) return;
    void setLearnFromEdits(settings.learnFromEdits);
  }, [isNative, settings.learnFromEdits]);

  useEffect(() => {
    if (!isNative) return;
    void setLaunchAtLogin(settings.launchAtLogin);
  }, [isNative, settings.launchAtLogin]);

  useEffect(() => {
    if (!isNative) return;
    void positionPillWindow(settings.pillPos);
  }, [isNative, settings.pillPos]);

  // Sync deterministic in-app focus target to Rust so Copy transcript vs in-app insertion is 100% exact
  useEffect(() => {
    const effective: InAppField | null =
      settingsOpen || welcomeOpen
        ? null
        : view === 'scratchpad'
          ? 'scratchpad'
          : focusedField;
    focusedFieldRef.current = effective;
    if (isNative) {
      void setAppFocusTarget(effective);
    }
  }, [isNative, view, focusedField, settingsOpen, welcomeOpen]);

  // In-app WebView2 hotkey bridge (bypasses Windows WebView2 <-> WH_KEYBOARD_LL focus conflict
  // inside Scratchpad, Search, Dictionary, Snippets, and Welcome sandbox).
  // Passes exact (vk, isDown) into the single deduplicated Rust gesture state machine.
  useEffect(() => {
    const parseNameToSentinel = (name: string): number => {
      const n = name.trim();
      if (n === 'Alt') return 0;
      if (n === 'Ctrl') return 1;
      if (n === 'Shift') return 2;
      if (n === 'Right Alt') return 0xa5;
      if (n === 'Left Alt') return 0xa4;
      if (n === 'Right Ctrl') return 0xa3;
      if (n === 'Left Ctrl') return 0xa2;
      if (n === 'Right Shift') return 0xa1;
      if (n === 'Left Shift') return 0xa0;
      if (n === 'Caps Lock') return 0x14;
      return 0;
    };

    const resolveTargets = (): [number, number | null] => {
      const s = settingsRef.current;
      if (s.hotkeyVk !== undefined) {
        return [s.hotkeyVk, s.hotkeyVk2 ?? null];
      }
      if (s.hotkey.includes('+')) {
        const parts = s.hotkey.split('+').map((p) => p.trim());
        if (parts.length >= 2) {
          return [parseNameToSentinel(parts[0]), parseNameToSentinel(parts[1])];
        }
      }
      return [parseNameToSentinel(s.hotkey), null];
    };

    const vkMatches = (target: number, actual: number): boolean => {
      if (target === 0) return actual === 0xa4 || actual === 0xa5;
      if (target === 1) return actual === 0xa2 || actual === 0xa3;
      if (target === 2) return actual === 0xa0 || actual === 0xa1;
      return target === actual;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
      }
      if (!isNative || settingsOpen || welcomeOpen) return;

      const mapped = mapKeyboardEventToHotkey(e);
      if (e.code === 'Escape') {
        void sendWebviewHotkeyEvent('cancel');
        return;
      }
      if (!mapped || e.repeat) return;

      const [t1, t2] = resolveTargets();
      const m1 = vkMatches(t1, mapped.vk);
      const m2 = t2 !== null && vkMatches(t2, mapped.vk);
      if (m1 || m2) {
        // Prevent Chromium/WebView2 from hijacking Right Ctrl+Right Shift (RTL/LTR flip)
        if (t2 !== null && ((t1 === 0xa3 && e.ctrlKey) || (t1 === 1 && e.ctrlKey))) {
          if (m2) e.preventDefault();
        }
        void sendWebviewHotkeyKey(mapped.vk, true);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
      }
      if (!isNative || settingsOpen || welcomeOpen) return;

      const mapped = mapKeyboardEventToHotkey(e);
      if (!mapped) return;

      const [t1, t2] = resolveTargets();
      const m1 = vkMatches(t1, mapped.vk);
      const m2 = t2 !== null && vkMatches(t2, mapped.vk);
      if (m1 || m2) {
        void sendWebviewHotkeyKey(mapped.vk, false);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      clearTimeout(scratchPulseTimerRef.current);
      clearTimeout(scratchLearnTimerRef.current);
    };
  }, [isNative, settingsOpen, welcomeOpen]);

  // Listen for live download progress, auto-load ready, pill acoustic state, and real transcripts
  useEffect(() => {
    if (!isNative) return;
    let unlistenTranscript: (() => void) | undefined;
    let unlistenProgress: (() => void) | undefined;
    let unlistenReady: (() => void) | undefined;
    let unlistenPillState: (() => void) | undefined;
    let unlistenLevel: (() => void) | undefined;
    let unlistenPillPos: (() => void) | undefined;
    let unlistenLearned: (() => void) | undefined;
    let cancelled = false;

    void (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const lLearned = await listen<LearnedCorrection[]>('ducttape:learned_corrections', (e) => {
        if (settingsRef.current.learnFromEdits && Array.isArray(e.payload)) {
          mergeLearnedCorrections(e.payload);
        }
      });
      if (cancelled) { lLearned(); return; }
      unlistenLearned = lLearned;

      const lProg = await listen<DownloadProgress>('engine:download_progress', (e) => {
        if (e.payload) setDownloadProgress(e.payload);
      });
      if (cancelled) { lProg(); return; }
      unlistenProgress = lProg;

      const lReady = await listen<EngineStatus>('engine:ready', (e) => {
        if (e.payload) setEngine(e.payload);
      });
      if (cancelled) { lReady(); return; }
      unlistenReady = lReady;

      const lState = await listen<{ mode: string; text: string }>('ducttape:pill_state', (e) => {
        if (e.payload) {
          setLivePillMode(e.payload.mode);
          if (e.payload.mode === 'hidden') liveLevelRef.current = 0;
        }
      });
      if (cancelled) { lState(); return; }
      unlistenPillState = lState;

      const lLevel = await listen<number>('pill:level', (e) => {
        liveLevelRef.current = Math.max(0, Math.min(1, e.payload || 0));
      });
      if (cancelled) { lLevel(); return; }
      unlistenLevel = lLevel;

      const lPos = await listen<'bottom' | 'top' | 'left' | 'right'>(
        'ducttape:pill_pos_changed',
        (e) => {
          if (e.payload) {
            setSettings((prev) => ({ ...prev, pillPos: e.payload }));
          }
        },
      );
      if (cancelled) { lPos(); return; }
      unlistenPillPos = lPos;

      const lTrans = await listen<{
        raw: string;
        text: string;
        app: string;
        isSelfWindow?: boolean;
        isEditable?: boolean;
        inAppTarget?: InAppField | null;
      }>('ducttape:transcript', (e) => {
        const payload = e.payload;
        if (!payload?.text) return;

        // Direct in-app dictation support (Scratchpad + Search + Dictionary + Snippets)
        if (payload.isSelfWindow || document.hasFocus()) {
          const target: InAppField | null =
            payload.inAppTarget ??
            (viewRef.current === 'scratchpad' ? 'scratchpad' : focusedFieldRef.current);

          if (target === 'onboarding') {
            setLastOnboardingTranscript({ id: ++nextIdRef.current, text: payload.text });
          } else if (target === 'scratchpad') {
            const box = scratchRef.current;
            const start = box ? (box.selectionStart ?? box.value.length) : null;
            const end = box ? (box.selectionEnd ?? box.value.length) : null;
            scratchWatchRef.current = { text: payload.text, at: Date.now() };
            setScratch((prev) => {
              const { next, caret } = insertTextSmart(prev, payload.text, start, end);
              requestAnimationFrame(() => {
                if (scratchRef.current) {
                  scratchRef.current.focus();
                  scratchRef.current.setSelectionRange(caret, caret);
                }
              });
              return next;
            });
            setScratchPulse(true);
            clearTimeout(scratchPulseTimerRef.current);
            scratchPulseTimerRef.current = window.setTimeout(() => setScratchPulse(false), 680);
          } else if (target === 'search') {
            const el = searchInputRef.current;
            setSearch((prev) =>
              insertTextSmart(prev, payload.text, el?.selectionStart ?? null, el?.selectionEnd ?? null)
                .next,
            );
          } else if (target === 'dictionary') {
            const el = dictInputRef.current;
            setDictInput((prev) =>
              insertTextSmart(prev, payload.text, el?.selectionStart ?? null, el?.selectionEnd ?? null)
                .next,
            );
          } else if (target === 'snippet-trigger') {
            const el = snipTrigRef.current;
            setSnipTrig((prev) =>
              insertTextSmart(prev, payload.text, el?.selectionStart ?? null, el?.selectionEnd ?? null)
                .next,
            );
          } else if (target === 'snippet-expansion') {
            const el = snipExpRef.current;
            setSnipExp((prev) =>
              insertTextSmart(prev, payload.text, el?.selectionStart ?? null, el?.selectionEnd ?? null)
                .next,
            );
          }
        }

        if (settingsRef.current.saveHistory) {
          const now = new Date();
          const hh = String(now.getHours()).padStart(2, '0');
          const mm = String(now.getMinutes()).padStart(2, '0');
          const iso = toIsoDate(now);
          setHistory((prev) => [
            {
              id: ++nextIdRef.current,
              app: payload.app || 'Notes',
              time: `${hh}:${mm}`,
              isoDate: iso,
              day: 'Today',
              raw: payload.text,
            },
            ...prev,
          ]);
        }
      });
      if (cancelled) { lTrans(); return; }
      unlistenTranscript = lTrans;
    })();

    return () => {
      cancelled = true;
      unlistenTranscript?.();
      unlistenProgress?.();
      unlistenReady?.();
      unlistenPillState?.();
      unlistenLevel?.();
      unlistenPillPos?.();
      unlistenLearned?.();
    };
  }, [isNative, mergeLearnedCorrections]);

  // Silent in-app Scratchpad edit learner (watches for up to 10 minutes after dictating into Scratchpad)
  useEffect(() => {
    if (!isNative || !settings.learnFromEdits) return;
    const watch = scratchWatchRef.current;
    if (!watch || Date.now() - watch.at > 600_000) return;

    clearTimeout(scratchLearnTimerRef.current);
    scratchLearnTimerRef.current = window.setTimeout(() => {
      void extractEditCorrections(watch.text, scratch).then(mergeLearnedCorrections);
    }, 1400);

    return () => clearTimeout(scratchLearnTimerRef.current);
  }, [isNative, settings.learnFromEdits, scratch, mergeLearnedCorrections]);

  const showToast = useCallback((text: string, undo?: () => void) => {
    clearTimeout(toastTimerRef.current);
    setToast({ text, undo });
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  const handlePreviewComplete = useCallback(
    (cond: InputCondition) => {
      const text = TONE_PREVIEW[appStyles.Notes];
      if (cond === 'nofield') {
        try {
          void navigator.clipboard.writeText(text);
        } catch {
          // ignore
        }
      }
      if (settings.saveHistory) {
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        setHistory((prev) => [
          {
            id: ++nextIdRef.current,
            app: cond === 'nofield' ? 'Clipboard' : 'Notes',
            time: `${hh}:${mm}`,
            isoDate: toIsoDate(now),
            day: 'Today',
            raw: text,
          },
          ...prev,
        ]);
      }
    },
    [appStyles.Notes, settings.saveHistory],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && settingsOpen) {
        setSettingsOpen(false);
        return;
      }
      if (welcomeOpen) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setView('home');
        requestAnimationFrame(() => searchInputRef.current?.focus());
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        openSettings('general');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settingsOpen, welcomeOpen, openSettings]);

  const toggleLightDark = () => {
    updateSetting('theme', isDark ? 'light' : 'dark');
  };

  const normalizedHistory = useMemo(
    () =>
      history.map((h) => ({
        ...h,
        isoDate: h.isoDate || todayIso,
      })),
    [history, todayIso],
  );

  const activeDates = useMemo(
    () => new Set(normalizedHistory.map((h) => h.isoDate)),
    [normalizedHistory],
  );

  const streakDays = useMemo(() => computeStreak(activeDates, today), [activeDates, today]);

  const recentDates = useMemo(
    () => Array.from(activeDates).sort((a, b) => (a < b ? 1 : -1)).slice(0, 7),
    [activeDates],
  );

  const todayWordTotal = useMemo(
    () =>
      normalizedHistory
        .filter((h) => h.isoDate === todayIso)
        .reduce((sum, h) => sum + wordCount(cleanTranscript(h.raw)), 0),
    [normalizedHistory, todayIso],
  );

  const todayEntryCount = useMemo(
    () => normalizedHistory.filter((h) => h.isoDate === todayIso).length,
    [normalizedHistory, todayIso],
  );

  const totalWordCount = useMemo(
    () => normalizedHistory.reduce((sum, h) => sum + wordCount(cleanTranscript(h.raw)), 0),
    [normalizedHistory],
  );

  const filteredHistory = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return normalizedHistory.filter((h) => {
      if (selectedDate && h.isoDate !== selectedDate) return false;
      if (!needle) return true;
      return cleanTranscript(h.raw).toLowerCase().includes(needle);
    });
  }, [normalizedHistory, search, selectedDate]);

  const groupedByDate = useMemo(() => {
    const map = new Map<string, typeof filteredHistory>();
    for (const entry of filteredHistory) {
      const list = map.get(entry.isoDate) ?? [];
      list.push(entry);
      map.set(entry.isoDate, list);
    }
    return Array.from(map.entries()).sort((a, b) => (a[0] < b[0] ? 1 : -1));
  }, [filteredHistory]);

  // Zero-twitch row collapse on delete + race-free Undo restore
  const handleDeleteEntry = (entry: TranscriptEntry) => {
    const index = history.findIndex((h) => h.id === entry.id);
    if (index === -1 || exitingIds.has(entry.id)) return;

    setExitingIds((prev) => {
      const next = new Set(prev);
      next.add(entry.id);
      return next;
    });

    const timerId = window.setTimeout(() => {
      deleteTimersRef.current.delete(entry.id);
      setHistory((prev) => prev.filter((h) => h.id !== entry.id));
      setExitingIds((prev) => {
        const next = new Set(prev);
        next.delete(entry.id);
        return next;
      });
    }, 275);
    deleteTimersRef.current.set(entry.id, timerId);

    showToast('Entry removed', () => {
      const pending = deleteTimersRef.current.get(entry.id);
      if (pending !== undefined) {
        clearTimeout(pending);
        deleteTimersRef.current.delete(entry.id);
        setExitingIds((prev) => {
          const next = new Set(prev);
          next.delete(entry.id);
          return next;
        });
      }
      setHistory((prev) => {
        if (prev.some((h) => h.id === entry.id)) return prev;
        const next = [...prev];
        next.splice(Math.min(index, next.length), 0, entry);
        return next;
      });
      setRestoredId(entry.id);
      clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = window.setTimeout(() => setRestoredId(null), 850);
    });
  };

  const handleDeleteAll = () => {
    deleteTimersRef.current.forEach((id) => clearTimeout(id));
    deleteTimersRef.current.clear();
    setExitingIds(new Set());
    const backup = [...history];
    setHistory([]);
    showToast('History cleared', () => setHistory(backup));
  };

  const handleDownloadModel = async () => {
    setEngineBusy(true);
    setEngineError(null);
    setDownloadProgress(null);
    try {
      const next = await downloadEngineModel();
      setEngine(next);
      setDownloadProgress(null);
      showToast(`${next.model} ready`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'Download failed');
      setEngineError(msg);
      showToast('Download failed');
    } finally {
      setEngineBusy(false);
    }
  };

  const handleImportModel = async () => {
    setEngineBusy(true);
    setEngineError(null);
    try {
      const next = await importModelFolder();
      if (next && !next.cancelled) {
        setEngine(next);
        showToast('Model imported and ready');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'Could not import model folder');
      setEngineError(msg);
    } finally {
      setEngineBusy(false);
    }
  };

  const completeWelcome = useCallback(() => {
    setWelcomeOpen(false);
    try {
      localStorage.setItem('ducttape:onboarding_done', '1');
    } catch {
      // ignore
    }
  }, []);

  const handleLoadModel = async () => {
    setEngineBusy(true);
    setEngineError(null);
    try {
      const next = await loadEngineModel();
      setEngine(next);
      const prov =
        next.provider === 'DmlExecutionProvider' || next.provider === 'CUDAExecutionProvider'
          ? 'GPU'
          : 'CPU';
      showToast(`Model ready on ${prov}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'Could not load model');
      setEngineError(msg);
      showToast('Model load failed');
    } finally {
      setEngineBusy(false);
    }
  };

  const handleDeleteModel = async () => {
    setEngineBusy(true);
    setEngineError(null);
    try {
      const next = await deleteEngineModel();
      setEngine(next);
      showToast('Model removed from disk');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'Could not remove model');
      setEngineError(msg);
      showToast('Could not remove model');
    } finally {
      setEngineBusy(false);
    }
  };

  const addDictWord = () => {
    const v = dictInput.trim();
    if (!v || dictionary.some((w) => w.toLowerCase() === v.toLowerCase())) return;
    setDictionary((prev) => [...prev, v]);
    setDictInput('');
  };

  const addSnippet = () => {
    const t = snipTrig.trim();
    const e = snipExp.trim();
    if (!t || !e) return;
    setSnippets((prev) => [{ id: String(Date.now()), trigger: t, expansion: e }, ...prev]);
    setSnipTrig('');
    setSnipExp('');
  };

  const handleMinimize = () => {
    setSettingsOpen(false);
    if (isNative) {
      void hideMainWindow();
    } else {
      showToast('Minimized to tray');
    }
  };

  const primaryNav: Array<{ id: MainView; label: string; icon: typeof Home; count?: number }> = [
    { id: 'home', label: 'Stream', icon: Home },
    { id: 'scratchpad', label: 'Scratchpad', icon: FileText },
  ];

  const speechNav: Array<{ id: MainView; label: string; icon: typeof Home; count?: number }> = [
    { id: 'dictionary', label: 'Dictionary', icon: BookOpen, count: dictionary.length },
    { id: 'snippets', label: 'Snippets', icon: Scissors, count: snippets.length },
    { id: 'style', label: 'Style', icon: Type },
  ];

  const viewTitles: Record<MainView, string> = {
    home: selectedDate ? formatDayHeading(selectedDate, todayIso) : `Today, ${todayMonthDay}`,
    dictionary: 'Dictionary',
    snippets: 'Snippets',
    style: 'Style',
    scratchpad: 'Scratchpad',
  };

  const isListening = livePillMode === 'listen' || livePillMode === 'lock' || livePillMode === 'wait';
  const isProcessing = livePillMode === 'proc';
  const langSummary =
    settings.languages.length === 1
      ? settings.languages[0]
      : `${settings.languages.length} languages`;

  return (
    <>
      <div
        className={`mac-shell${leftOpen ? '' : ' no-left'}${rightOpen ? '' : ' no-right'}`}
      >
        {/* UNIFIED MACOS TOP TOOLBAR */}
        <header className="mac-topbar">
          <div className="tb-left">
            <LiquidMorphButton
              active={!leftOpen}
              ariaLabel={leftOpen ? 'Hide sidebar' : 'Show sidebar'}
              className="tb-icon"
              peakBlur={1.8}
              idleContent={<PanelLeftClose size={15} strokeWidth={1.65} />}
              activeContent={<PanelLeftOpen size={15} strokeWidth={1.65} />}
              onClick={() => setLeftOpen((v) => !v)}
            />
            <div className="brand-inline">
              <svg
                className="brand-mark"
                width="16"
                height="16"
                viewBox="0 0 512 512"
                fill="none"
                aria-hidden="true"
              >
                <defs>
                  <clipPath id="dt-stem-topbar">
                    <rect width="298" height="512" />
                  </clipPath>
                </defs>
                <g transform="translate(-3 0)" fill="currentColor">
                  <circle cx="246" cy="312" r="116" clipPath="url(#dt-stem-topbar)" />
                  <rect x="316" y="84" width="72" height="344" rx="36" />
                </g>
              </svg>
              <span>Ducttape</span>
            </div>
          </div>

          <div className="tb-center">
            <span className="tb-crumb">{viewTitles[view]}</span>
          </div>

          <div className="tb-right">
            <LiquidMorphButton
              active={isDark}
              ariaLabel="Toggle theme"
              className="tb-icon"
              peakBlur={2.1}
              idleContent={<Moon size={14.5} strokeWidth={1.65} />}
              activeContent={<Sun size={14.5} strokeWidth={1.65} />}
              onClick={toggleLightDark}
            />
            <LiquidMorphButton
              active={!rightOpen}
              ariaLabel={rightOpen ? 'Hide inspector' : 'Show inspector'}
              className="tb-icon"
              peakBlur={1.8}
              idleContent={<PanelRightClose size={15} strokeWidth={1.65} />}
              activeContent={<PanelRightOpen size={15} strokeWidth={1.65} />}
              onClick={() => setRightOpen((v) => !v)}
            />
            <button type="button" className="tb-tray-btn" onClick={handleMinimize}>
              Tray
            </button>
          </div>
        </header>

        {/* 3-PANE SMOOTH-GLIDING MACOS WORKSPACE */}
        <div className="mac-body">
          {/* LEFT FROSTED SIDEBAR */}
          <aside className={`mac-left${leftOpen ? '' : ' collapsed'}`} aria-hidden={!leftOpen}>
            <div className="mac-left-inner">
              <div className="mac-left-scroll">
                <nav className="sb-nav" role="tablist" aria-label="Workspace navigation">
                  <div className="nav-spring-pill" ref={navPillRef} aria-hidden="true" />

                  <div className="sb-group-head">
                    <FolderOpen size={13.5} strokeWidth={1.65} className="sb-folder" />
                    <span>Workspace</span>
                  </div>
                  {primaryNav.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        ref={registerNav(item.id)}
                        type="button"
                        role="tab"
                        aria-selected={view === item.id}
                        onClick={() => {
                          setView(item.id);
                          setSelectedDate(null);
                        }}
                      >
                        <Icon size={14.5} strokeWidth={1.65} trigger="parent" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}

                  <div className="sb-group-head">
                    <AudioLines size={13.5} strokeWidth={1.65} className="sb-folder" />
                    <span>Speech</span>
                  </div>
                  {speechNav.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        ref={registerNav(item.id)}
                        type="button"
                        role="tab"
                        aria-selected={view === item.id}
                        onClick={() => setView(item.id)}
                      >
                        <Icon size={14.5} strokeWidth={1.65} trigger="parent" />
                        <span>{item.label}</span>
                        {item.count !== undefined && item.count > 0 && (
                          <span className="sb-count">{item.count}</span>
                        )}
                      </button>
                    );
                  })}
                </nav>

                {recentDates.length > 0 && (
                  <div className="sb-dates">
                    <div className="sb-group-head">
                      <span>Daily logs</span>
                    </div>
                    {recentDates.map((iso) => (
                      <button
                        key={iso}
                        type="button"
                        className={`sb-date-row${selectedDate === iso ? ' on' : ''}`}
                        onClick={() => {
                          setView('home');
                          setSelectedDate(selectedDate === iso ? null : iso);
                        }}
                      >
                        <FileText size={13.5} strokeWidth={1.6} trigger="parent" />
                        <span>{iso}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="mac-left-foot">
                <button
                  type="button"
                  className="foot-status"
                  onClick={() => openSettings('engine')}
                >
                  <span>{engine.downloaded ? shortModelLabel(engine.model) : 'Download model'}</span>
                </button>
                <button
                  type="button"
                  className="tb-icon"
                  aria-label="Open settings"
                  onClick={() => openSettings('general')}
                >
                  <Settings size={14.5} strokeWidth={1.65} trigger="parent" />
                </button>
              </div>
            </div>
          </aside>

          {/* CENTER PURE DOCUMENT SHEET */}
          <main className="mac-center">
            <div className="doc-shell">
              <div className="doc-head">
                <div className="doc-title-group">
                  <h1>{viewTitles[view]}</h1>
                  {view === 'home' && !selectedDate && (
                    <span className="doc-date-meta">
                      {todayWeekday}  Week {weekNum}
                    </span>
                  )}
                </div>

                <div className="doc-head-right">
                  {view === 'home' && (
                    <label className="doc-search">
                      <Search size={13} strokeWidth={1.7} />
                      <input
                        ref={searchInputRef}
                        value={search}
                        onFocus={() => setFocusedField('search')}
                        onBlur={() => setFocusedField((prev) => (prev === 'search' ? null : prev))}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search"
                        aria-label="Search transcripts"
                      />
                    </label>
                  )}
                  <button
                    type="button"
                    className="doc-pill-btn"
                    onClick={() => openSettings('engine')}
                  >
                    {engine.downloaded ? (
                      <>
                        <Cpu size={13} strokeWidth={1.65} trigger="parent" />
                        <span>
                          {engine.loaded
                            ? 'Ready'
                            : engine.provider === 'DmlExecutionProvider' ||
                                engine.provider === 'CUDAExecutionProvider'
                              ? 'GPU'
                              : 'CPU'}
                        </span>
                      </>
                    ) : (
                      <>
                        <Download size={13} strokeWidth={1.65} trigger="parent" />
                        <span>Download model</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div key={view} className="pane-enter doc-stage">
                {view === 'home' && (
                  <>
                    {/* SERENE STUDIO VOICE STAGE (replaces weak Quick scratch textarea) */}
                    <section
                      className={`voice-stage${isListening ? ' live' : ''}${isProcessing ? ' proc' : ''}`}
                      aria-label="Voice status"
                    >
                      <div className="vs-left">
                        <VoiceStageWave mode={livePillMode} levelRef={liveLevelRef} />
                        <div className="vs-copy">
                          <b>
                            {isListening
                              ? 'Listening'
                              : isProcessing
                                ? 'Transcribing locally'
                                : engine.downloaded
                                  ? 'Ready anywhere'
                                  : 'Install speech model'}
                          </b>
                          <span>
                            {engine.downloaded
                              ? isListening
                                ? 'Speak naturally, release or press shortcut to finish'
                                : isProcessing
                                  ? 'Working locally on your device'
                                  : 'Hold shortcut, or double tap to lock'
                              : `${engine.model} runs privately on your device`}
                          </span>
                        </div>
                      </div>

                      <div className="vs-right">
                        <button
                          type="button"
                          className="vs-keycap"
                          onClick={() => openSettings('general')}
                          title="Change shortcut"
                        >
                          {settings.hotkey}
                        </button>
                        <button
                          type="button"
                          className="vs-lang"
                          onClick={() => openSettings('engine')}
                          title="Configure language & model"
                        >
                          {langSummary}
                        </button>
                      </div>
                    </section>

                    <section className="stream-section">
                      <div className="stream-head">
                        <div>
                          <b>Stream</b>
                          <span>Local voice log</span>
                        </div>
                        <span className="stream-count">
                          {filteredHistory.length}{' '}
                          {filteredHistory.length === 1 ? 'entry' : 'entries'}
                        </span>
                      </div>

                      {groupedByDate.map(([iso, group]) => (
                        <div key={iso} className="day-block">
                          <div className="day-divider">
                            <span className="day-label">{formatDayHeading(iso, todayIso)}</span>
                            <i className="day-rule" aria-hidden="true" />
                            <span className="day-count">
                              {group.length} {group.length === 1 ? 'entry' : 'entries'}
                            </span>
                          </div>

                          {group.map((entry) => {
                            const cleaned = cleanTranscript(entry.raw);
                            const fixes = (entry.raw.match(/~[^~]+~/g) || []).length;
                            const open = expandedId === entry.id;
                            const isExiting = exitingIds.has(entry.id);
                            const isRestored = restoredId === entry.id;
                            return (
                              <div
                                key={entry.id}
                                className={`stream-row-shell${isExiting ? ' exiting' : ''}${isRestored ? ' restored' : ''}`}
                              >
                                <div className="stream-row-clip">
                                  <div className="stream-row">
                                  <span className="stream-time">{entry.time}</span>
                                  <button
                                    type="button"
                                    className="stream-body"
                                    aria-expanded={open}
                                    onClick={() => setExpandedId(open ? null : entry.id)}
                                  >
                                    <p>{cleaned}</p>
                                    <div className="stream-meta">
                                      <span className="app-tag">{entry.app}</span>
                                      <span>
                                        {wordCount(cleaned)}{' '}
                                        {wordCount(cleaned) === 1 ? 'word' : 'words'}
                                      </span>
                                      {fixes > 0 && <span>{fixes} cleaned</span>}
                                    </div>
                                  </button>
                                  <div className="stream-actions">
                                    <LiquidCopyButton text={cleaned} compact dark={isDark} />
                                    <button
                                      type="button"
                                      className="icon-btn"
                                      aria-label="Delete transcript"
                                      onClick={() => handleDeleteEntry(entry)}
                                    >
                                      <Trash size={14} strokeWidth={1.65} trigger="parent" />
                                    </button>
                                  </div>
                                  {open && (
                                    <div className="stream-raw">
                                      <div>
                                        {entry.raw.split(/(~[^~]+~)/g).map((part, idx) =>
                                          part.startsWith('~') && part.endsWith('~') && part.length > 2 ? (
                                            <s key={idx}>{part.slice(1, -1)}</s>
                                          ) : (
                                            <span key={idx}>{part}</span>
                                          ),
                                        )}
                                      </div>
                                      <div className="stream-raw-foot">
                                        <span>Raw speech</span>
                                        <LiquidCopyButton
                                          text={entry.raw.replace(/~/g, '')}
                                          dark={isDark}
                                        />
                                      </div>
                                    </div>
                                  )}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ))}

                      {filteredHistory.length === 0 && (
                        <div className="empty-state">
                          <p>
                            {search
                              ? 'No matching transcripts.'
                              : selectedDate
                                ? `No dictations logged on ${selectedDate}.`
                                : `Hold ${settings.hotkey} anywhere on Windows to dictate.`}
                          </p>
                          {!search && !selectedDate && !engine.downloaded && (
                            <button
                              type="button"
                              className="insp-link"
                              onClick={() => openSettings('engine')}
                            >
                              Download {engine.model} in Engine
                            </button>
                          )}
                        </div>
                      )}
                    </section>
                  </>
                )}

                {view === 'dictionary' && (
                  <div className="sub-view">
                    <div className="add-bar">
                      <div className="field-box">
                        <input
                          ref={dictInputRef}
                          value={dictInput}
                          onFocus={() => setFocusedField('dictionary')}
                          onBlur={() =>
                            setFocusedField((prev) => (prev === 'dictionary' ? null : prev))
                          }
                          onChange={(e) => setDictInput(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && addDictWord()}
                          placeholder="Add word, name, or acronym"
                        />
                      </div>
                      <button type="button" className="btn-solid" onClick={addDictWord}>
                        Add
                      </button>
                    </div>
                    {dictionary.length === 0 ? (
                      <div className="empty-state">
                        <p>Words added here keep exact spelling and casing across every app.</p>
                      </div>
                    ) : (
                      <div className="chips">
                        {dictionary.map((word) => (
                          <span key={word} className="chip">
                            {word}
                            <button
                              type="button"
                              aria-label={`Remove ${word}`}
                              onClick={() =>
                                setDictionary((prev) => prev.filter((w) => w !== word))
                              }
                            >
                              <X size={11} strokeWidth={1.8} />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {view === 'snippets' && (
                  <div className="sub-view">
                    <div className="snip-bar">
                      <div className="field-box">
                        <input
                          ref={snipTrigRef}
                          value={snipTrig}
                          onFocus={() => setFocusedField('snippet-trigger')}
                          onBlur={() =>
                            setFocusedField((prev) => (prev === 'snippet-trigger' ? null : prev))
                          }
                          onChange={(e) => setSnipTrig(e.target.value)}
                          placeholder="When I say"
                        />
                      </div>
                      <div className="field-box">
                        <input
                          ref={snipExpRef}
                          value={snipExp}
                          onFocus={() => setFocusedField('snippet-expansion')}
                          onBlur={() =>
                            setFocusedField((prev) => (prev === 'snippet-expansion' ? null : prev))
                          }
                          onChange={(e) => setSnipExp(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && addSnippet()}
                          placeholder="Insert text"
                        />
                      </div>
                      <button type="button" className="btn-solid" onClick={addSnippet}>
                        Add
                      </button>
                    </div>
                    {snippets.length === 0 ? (
                      <div className="empty-state">
                        <p>Voice shortcuts expand spoken phrases into full text automatically.</p>
                      </div>
                    ) : (
                      <div className="list-card">
                        {snippets.map((s) => (
                          <div key={s.id} className="snip-row">
                            <div className="snip-body">
                              <span className="snip-trig">{s.trigger}</span>
                              <span className="snip-exp">{s.expansion}</span>
                            </div>
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Remove ${s.trigger}`}
                              onClick={() =>
                                setSnippets((prev) => prev.filter((x) => x.id !== s.id))
                              }
                            >
                              <X size={14} strokeWidth={1.7} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    {learnedCorrections.length > 0 && (
                      <div className="learned-section">
                        <div className="learned-head">
                          <span>Learned from edits</span>
                          <button
                            type="button"
                            className="rhythm-reset"
                            onClick={() => setLearnedCorrections([])}
                          >
                            Clear
                          </button>
                        </div>
                        <div className="list-card">
                          {learnedCorrections.map((s) => (
                            <div key={s.id} className="snip-row">
                              <div className="snip-body">
                                <span className="snip-trig">{s.trigger}</span>
                                <span className="snip-exp">{s.expansion}</span>
                              </div>
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Remove learned correction ${s.trigger}`}
                                onClick={() =>
                                  setLearnedCorrections((prev) => prev.filter((x) => x.id !== s.id))
                                }
                              >
                                <X size={14} strokeWidth={1.7} />
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {view === 'style' && (
                  <div className="sub-view">
                    <div className="style-sample">
                      <div className="style-sample-meta">
                        <span>{previewApp}</span>
                        <span>{appStyles[previewApp]}</span>
                      </div>
                      <p>{TONE_PREVIEW[appStyles[previewApp]]}</p>
                    </div>
                    <div className="list-card">
                      {APPS.map((a) => (
                        <div key={a} className="s-row">
                          <div>
                            <b>{a}</b>
                          </div>
                          <SpringMenu
                            ariaLabel={`${a} tone`}
                            options={TONE_OPTIONS}
                            value={appStyles[a]}
                            onChange={(v) => {
                              setAppStyles((prev) => ({ ...prev, [a]: v as ToneKind }));
                              setPreviewApp(a);
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {view === 'scratchpad' && (
                  <div className="sub-view scratch-studio">
                    <div
                      className={`scratch-stage${isListening ? ' live' : ''}${isProcessing ? ' proc' : ''}`}
                    >
                      <div className="scratch-stage-left">
                        <VoiceStageWave mode={livePillMode} levelRef={liveLevelRef} compact />
                        <span className="scratch-status">
                          {isListening
                            ? 'Listening into scratchpad'
                            : isProcessing
                              ? 'Transcribing locally'
                              : `Hold ${settings.hotkey} to dictate straight here`}
                        </span>
                      </div>

                      <div className="scratch-stage-right">
                        <span className="scratch-words">
                          {wordCount(scratch)} {wordCount(scratch) === 1 ? 'word' : 'words'}
                        </span>
                        {scratch.trim() && (
                          <>
                            <LiquidCopyButton text={scratch} dark={isDark} />
                            <button
                              type="button"
                              className="scratch-clear"
                              onClick={() => {
                                const backup = scratch;
                                scratchWatchRef.current = null;
                                clearTimeout(scratchLearnTimerRef.current);
                                setScratch('');
                                showToast('Scratchpad cleared', () => setScratch(backup));
                              }}
                            >
                              Clear
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    <div className={`scratch-sheet${scratchPulse ? ' pulse' : ''}`}>
                      <textarea
                        ref={scratchRef}
                        className="scratch-box"
                        dir="auto"
                        value={scratch}
                        onChange={(e) => setScratch(e.target.value)}
                        placeholder={`Start speaking with ${settings.hotkey}, or write freely...`}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          </main>

          {/* RIGHT STREAK & CALENDAR RAIL (ONE COHESIVE PURPOSE, NO DUPLICATE TABS) */}
          <aside className={`mac-right${rightOpen ? '' : ' collapsed'}`} aria-hidden={!rightOpen}>
            <div className="mac-right-inner">
              <div className="rhythm-panel">
                <div className="rhythm-head">
                  <span className="rhythm-eyebrow">Streak</span>
                  {selectedDate && (
                    <button
                      type="button"
                      className="rhythm-reset"
                      onClick={() => setSelectedDate(null)}
                    >
                      Show all
                    </button>
                  )}
                </div>

                <div className="streak-hero">
                  <b>{streakDays}</b>
                  <span>{streakDays === 1 ? 'day' : 'days'}</span>
                </div>

                <div className="week-dots" aria-label="This week activity">
                  {currentWeekIsos.map((iso, i) => {
                    const hit = activeDates.has(iso);
                    const isTd = iso === todayIso;
                    return (
                      <div key={iso} className={`wdot${hit ? ' hit' : ''}${isTd ? ' td' : ''}`}>
                        <i aria-hidden="true" />
                        <span>{WEEK_LETTERS[i]}</span>
                      </div>
                    );
                  })}
                </div>

                <div className="rhythm-stats">
                  <div className="rstat">
                    <b>{todayWordTotal}</b>
                    <span>today ({todayEntryCount})</span>
                  </div>
                  <div className="rstat">
                    <b>{formatMinutesSaved(totalWordCount)}</b>
                    <span>saved overall</span>
                  </div>
                </div>
              </div>

              <div className="insp-cal-elevated">
                <MiniCalendar
                  activeDates={activeDates}
                  selectedDate={selectedDate}
                  onSelectDate={(iso) => {
                    setSelectedDate(iso);
                    if (iso) setView('home');
                  }}
                />
              </div>

              <div className="rail-footnote">
                <button type="button" onClick={() => openSettings('general')}>
                  <span>Shortcut</span>
                  <kbd>{settings.hotkey}</kbd>
                </button>
                <button type="button" onClick={() => openSettings('engine')}>
                  <span>Language</span>
                  <span>{langSummary}</span>
                </button>
              </div>
            </div>
          </aside>
        </div>
      </div>

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsInitialTab}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onUpdate={updateSetting}
        microphones={microphones}
        engine={engine}
        engineBusy={engineBusy}
        downloadProgress={downloadProgress}
        engineError={engineError}
        onDownloadEngine={handleDownloadModel}
        onImportEngine={handleImportModel}
        onLoadEngine={handleLoadModel}
        onDeleteEngine={handleDeleteModel}
        onDeleteAllHistory={handleDeleteAll}
        onOpenWelcome={() => setWelcomeOpen(true)}
      />

      <WelcomeModal
        open={welcomeOpen}
        onComplete={completeWelcome}
        settings={settings}
        onUpdate={updateSetting}
        engine={engine}
        engineBusy={engineBusy}
        downloadProgress={downloadProgress}
        engineError={engineError}
        onDownloadEngine={handleDownloadModel}
        onImportEngine={handleImportModel}
        livePillMode={livePillMode}
        liveLevelRef={liveLevelRef}
        lastTranscript={lastOnboardingTranscript}
      />

      {!isNative && (
        <FloatingPill
          ref={pillRef}
          position={settings.pillPos}
          hotkeyLabel={settings.hotkey}
          lockEnabled={settings.lockEnabled}
          inputCondition={inputCond}
          onComplete={handlePreviewComplete}
        />
      )}

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          <span>{toast.text}</span>
          {toast.undo && (
            <button
              type="button"
              onClick={() => {
                toast.undo?.();
                setToast(null);
              }}
            >
              Undo
            </button>
          )}
        </div>
      )}
    </>
  );
}
