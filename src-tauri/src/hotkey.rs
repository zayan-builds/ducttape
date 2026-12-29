use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

/// Special sentinel VK codes:
/// 0 = Any Alt (VK_LMENU | VK_RMENU)
/// 1 = Any Ctrl (VK_LCONTROL | VK_RCONTROL)
/// 2 = Any Shift (VK_LSHIFT | VK_RSHIFT)
/// 0xFFFF = Unused (for VK2 in single-key mode)
/// Any other value >= 8 = exact Win32 Virtual-Key code
const UNUSED_VK: u16 = 0xFFFF;
const LLKHF_INJECTED: u32 = 0x10;

/// Timing constants tuned for both ultra-fast double-taps (5-40 ms) and relaxed taps:
const QUICK_TAP_MAX_MS: u64 = 340;
const WAIT_TAP_TIMEOUT_MS: u64 = 520;
const GRACE_LOCK_MS: u64 = 340;
const LOCK_OVERSHOOT_GUARD_MS: u64 = 360;
const STALE_HOLD_HEAL_MS: u64 = 12_000;
const STALE_MOD_EXPIRE_MS: u64 = 45_000;
const LL_DEDUP_WINDOW_MS: u64 = 250;

static HOTKEY_VK1: AtomicU16 = AtomicU16::new(0xA3); // Right Ctrl default
static HOTKEY_VK2: AtomicU16 = AtomicU16::new(0xA1); // Right Shift default
static LOCK_ENABLED: AtomicBool = AtomicBool::new(true);
static HOTKEY_PAUSED: AtomicBool = AtomicBool::new(false);

/// Tracks when the user last pressed a navigation/edit key (Enter, Backspace, Tab, arrows, etc.)
/// so paste.rs never injects a phantom leading space after starting a new line or switching fields.
static LAST_NAV_MS: AtomicU64 = AtomicU64::new(0);

/// 8-slot ring buffer deduplicates WebView2 fallback events against synchronous WH_KEYBOARD_LL
/// events even during rapid 2-key chords so async IPC callbacks can never overwrite newer transitions.
const LL_DEDUP_SLOTS: usize = 8;
static LL_DEDUP_RING: Mutex<[(u64, u16, bool); LL_DEDUP_SLOTS]> =
    Mutex::new([(0, UNUSED_VK, false); LL_DEDUP_SLOTS]);
static LL_DEDUP_IDX: AtomicU64 = AtomicU64::new(0);

static EVENT_TX: OnceLock<mpsc::Sender<&'static str>> = OnceLock::new();
static TIMER_TX: OnceLock<mpsc::Sender<TimerMsg>> = OnceLock::new();

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TimerMsg {
    ArmWaitTap { gen: u64, duration_ms: u64 },
    ArmGraceLock { gen: u64, duration_ms: u64 },
    Disarm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GestureState {
    Idle,
    Hold { down_ms: u64 },
    WaitTap { released_ms: u64 },
    GraceLock { released_ms: u64 },
    Locked { locked_ms: u64 },
}

struct HotkeyMachine {
    state: GestureState,
    vk1_down: bool,
    vk2_down: bool,
    vk1_down_ms: u64,
    vk2_down_ms: u64,
    last_event_ms: u64,
    timer_gen: u64,
}

impl HotkeyMachine {
    const fn new() -> Self {
        Self {
            state: GestureState::Idle,
            vk1_down: false,
            vk2_down: false,
            vk1_down_ms: 0,
            vk2_down_ms: 0,
            last_event_ms: 0,
            timer_gen: 0,
        }
    }

    fn reset(&mut self) {
        self.state = GestureState::Idle;
        self.vk1_down = false;
        self.vk2_down = false;
        self.timer_gen = self.timer_gen.wrapping_add(1);
    }

    fn next_timer_gen(&mut self) -> u64 {
        self.timer_gen = self.timer_gen.wrapping_add(1);
        self.timer_gen
    }

    /// Processes a single key event deterministically and returns an optional semantic action
    /// plus an optional timer instruction.
    fn process_key(
        &mut self,
        t: u64,
        _t1: u16,
        t2: u16,
        lock_enabled: bool,
        m1: bool,
        m2: bool,
        is_down: bool,
    ) -> (Option<&'static str>, Option<TimerMsg>) {
        if !m1 && !m2 {
            return (None, None);
        }

        let is_combo = t2 != UNUSED_VK;
        let prev_ev = self.last_event_ms;
        self.last_event_ms = t;

        if is_down {
            // Self-heal if a previous keyup was swallowed by an elevated window (e.g. UAC / games):
            // During a real physical hold Windows sends key-repeat every 33-500ms, so >1500ms
            // of silence before a fresh keydown guarantees any leftover Hold is stale.
            if matches!(self.state, GestureState::Hold { .. })
                && prev_ev != 0
                && t.saturating_sub(prev_ev) > STALE_HOLD_HEAL_MS
            {
                self.state = GestureState::Idle;
                if !m1 {
                    self.vk1_down = false;
                }
                if !m2 {
                    self.vk2_down = false;
                }
            }

            if m1 {
                self.vk1_down = true;
                self.vk1_down_ms = t;
            }
            if m2 {
                self.vk2_down = true;
                self.vk2_down_ms = t;
            }

            // Expire any stale modifier flag older than 45s (e.g. Win+L swallowed keyup)
            if is_combo && matches!(self.state, GestureState::Idle) {
                if !m1 && self.vk1_down && t.saturating_sub(self.vk1_down_ms) > STALE_MOD_EXPIRE_MS {
                    self.vk1_down = false;
                }
                if !m2 && self.vk2_down && t.saturating_sub(self.vk2_down_ms) > STALE_MOD_EXPIRE_MS {
                    self.vk2_down = false;
                }
            }

            let satisfied = if is_combo {
                self.vk1_down && self.vk2_down
            } else {
                self.vk1_down
            };

            if !satisfied {
                return (None, None);
            }

            match self.state {
                GestureState::Idle => {
                    self.state = GestureState::Hold { down_ms: t };
                    self.next_timer_gen();
                    (Some("start"), Some(TimerMsg::Disarm))
                }
                GestureState::WaitTap { released_ms } => {
                    if lock_enabled && t.saturating_sub(released_ms) <= WAIT_TAP_TIMEOUT_MS {
                        self.state = GestureState::Locked { locked_ms: t };
                        self.next_timer_gen();
                        (Some("lock"), Some(TimerMsg::Disarm))
                    } else {
                        self.state = GestureState::Hold { down_ms: t };
                        self.next_timer_gen();
                        (Some("start"), Some(TimerMsg::Disarm))
                    }
                }
                GestureState::GraceLock { released_ms } => {
                    if lock_enabled && t.saturating_sub(released_ms) <= GRACE_LOCK_MS {
                        // Mid-dictation Ctrl+Shift (hold) -> release Shift -> press Shift -> LOCK!
                        self.state = GestureState::Locked { locked_ms: t };
                        self.next_timer_gen();
                        (Some("lock"), Some(TimerMsg::Disarm))
                    } else {
                        self.state = GestureState::Hold { down_ms: t };
                        self.next_timer_gen();
                        (Some("start"), Some(TimerMsg::Disarm))
                    }
                }
                GestureState::Locked { locked_ms } => {
                    // Guard against fast double-tap bounce overshoot stopping a just-locked session
                    if t.saturating_sub(locked_ms) < LOCK_OVERSHOOT_GUARD_MS {
                        return (None, None);
                    }
                    self.state = GestureState::Idle;
                    self.next_timer_gen();
                    (Some("finish"), Some(TimerMsg::Disarm))
                }
                GestureState::Hold { .. } => {
                    // Repeated keydown while physically held (OS auto-repeat)
                    (None, None)
                }
            }
        } else {
            // Key UP
            if m1 {
                self.vk1_down = false;
            }
            if m2 {
                self.vk2_down = false;
            }

            match self.state {
                GestureState::Hold { down_ms } => {
                    let held_ms = t.saturating_sub(down_ms);
                    if !lock_enabled {
                        self.state = GestureState::Idle;
                        self.next_timer_gen();
                        if held_ms < 280 {
                            (Some("short_tap"), Some(TimerMsg::Disarm))
                        } else {
                            (Some("finish"), Some(TimerMsg::Disarm))
                        }
                    } else if held_ms <= QUICK_TAP_MAX_MS {
                        // Quick tap: enter WaitTap so a second tap (fast 5ms OR slow 600ms) locks hands-free!
                        self.state = GestureState::WaitTap { released_ms: t };
                        let gen = self.next_timer_gen();
                        (
                            Some("wait"),
                            Some(TimerMsg::ArmWaitTap {
                                gen,
                                duration_ms: WAIT_TAP_TIMEOUT_MS,
                            }),
                        )
                    } else if is_combo && (self.vk1_down != self.vk2_down) {
                        // User held a 2-key combo > 520ms, released ONLY one key while still holding the other.
                        // Give a short 300ms grace window so pressing it again locks hands-free mid-dictation;
                        // releasing the remaining key immediately finishes with zero extra latency.
                        self.state = GestureState::GraceLock { released_ms: t };
                        let gen = self.next_timer_gen();
                        (
                            None,
                            Some(TimerMsg::ArmGraceLock {
                                gen,
                                duration_ms: GRACE_LOCK_MS,
                            }),
                        )
                    } else {
                        // Normal hold-to-talk release (both keys lifted or single key released) -> instant finish!
                        self.state = GestureState::Idle;
                        self.next_timer_gen();
                        (Some("finish"), Some(TimerMsg::Disarm))
                    }
                }
                GestureState::GraceLock { .. } => {
                    // User lifted the remaining key during the 300ms grace window -> finish immediately!
                    if !self.vk1_down && !self.vk2_down {
                        self.state = GestureState::Idle;
                        self.next_timer_gen();
                        (Some("finish"), Some(TimerMsg::Disarm))
                    } else {
                        (None, None)
                    }
                }
                GestureState::Locked { .. } => {
                    // Releasing keys while in Locked mode never interrupts recording
                    (None, None)
                }
                GestureState::WaitTap { .. } | GestureState::Idle => (None, None),
            }
        }
    }

    fn process_escape(&mut self) -> (Option<&'static str>, Option<TimerMsg>) {
        if self.state != GestureState::Idle {
            self.state = GestureState::Idle;
            self.next_timer_gen();
            (Some("cancel"), Some(TimerMsg::Disarm))
        } else {
            (None, None)
        }
    }

    fn on_timer_expired(&mut self, gen: u64) -> Option<&'static str> {
        if gen != self.timer_gen {
            return None;
        }
        match self.state {
            GestureState::WaitTap { .. } => {
                self.state = GestureState::Idle;
                self.next_timer_gen();
                Some("short_tap")
            }
            GestureState::GraceLock { .. } => {
                self.state = GestureState::Idle;
                self.next_timer_gen();
                Some("finish")
            }
            _ => None,
        }
    }
}

static MACHINE: Mutex<HotkeyMachine> = Mutex::new(HotkeyMachine::new());

#[inline]
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn last_nav_key_ms() -> u64 {
    LAST_NAV_MS.load(Ordering::Relaxed)
}

pub fn set_hotkey_paused(paused: bool) {
    HOTKEY_PAUSED.store(paused, Ordering::SeqCst);
    if paused {
        if let Ok(mut m) = MACHINE.lock() {
            m.reset();
        }
        send_timer(TimerMsg::Disarm);
    }
}

pub fn set_lock_enabled(enabled: bool) {
    LOCK_ENABLED.store(enabled, Ordering::SeqCst);
}

pub fn set_hotkey_codes(vk1: u16, vk2: Option<u16>) {
    let next_vk2 = vk2.unwrap_or(UNUSED_VK);
    // Do NOT wipe an active Hold/Locked session if the hotkey codes didn't actually change
    // (protects against spurious config syncs interrupting a live dictation).
    if HOTKEY_VK1.load(Ordering::Relaxed) == vk1 && HOTKEY_VK2.load(Ordering::Relaxed) == next_vk2 {
        return;
    }
    HOTKEY_VK1.store(vk1, Ordering::Relaxed);
    HOTKEY_VK2.store(next_vk2, Ordering::Relaxed);
    if let Ok(mut m) = MACHINE.lock() {
        m.reset();
    }
    send_timer(TimerMsg::Disarm);
}

fn name_to_vk(name: &str) -> u16 {
    match name.trim() {
        "Alt" => 0,
        "Ctrl" => 1,
        "Shift" => 2,
        "Right Alt" => 0xA5,
        "Left Alt" => 0xA4,
        "Right Ctrl" => 0xA3,
        "Left Ctrl" => 0xA2,
        "Right Shift" => 0xA1,
        "Left Shift" => 0xA0,
        "Caps Lock" => 0x14,
        _ => 0,
    }
}

pub fn set_hotkey_mode(name: &str, vk: Option<u16>, vk2: Option<u16>) {
    if let Some(c1) = vk {
        set_hotkey_codes(c1, vk2);
        return;
    }
    if name.contains('+') {
        let parts: Vec<&str> = name.split('+').map(|s| s.trim()).collect();
        if parts.len() >= 2 {
            set_hotkey_codes(name_to_vk(parts[0]), Some(name_to_vk(parts[1])));
            return;
        }
    }
    set_hotkey_codes(name_to_vk(name), None);
}

#[cfg(target_os = "windows")]
fn vk_matches(target: u16, actual: u16) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_RCONTROL, VK_RMENU, VK_RSHIFT,
    };
    match target {
        UNUSED_VK => false,
        0 => actual == VK_LMENU || actual == VK_RMENU,
        1 => actual == VK_LCONTROL || actual == VK_RCONTROL,
        2 => actual == VK_LSHIFT || actual == VK_RSHIFT,
        exact => actual == exact,
    }
}

#[cfg(not(target_os = "windows"))]
fn vk_matches(target: u16, actual: u16) -> bool {
    match target {
        UNUSED_VK => false,
        0 => actual == 0xA4 || actual == 0xA5,
        1 => actual == 0xA2 || actual == 0xA3,
        2 => actual == 0xA0 || actual == 0xA1,
        exact => actual == exact,
    }
}

fn is_nav_or_break_vk(vk: u16) -> bool {
    matches!(
        vk,
        0x08 | // VK_BACK
        0x09 | // VK_TAB
        0x0D | // VK_RETURN
        0x21 | // VK_PRIOR (PageUp)
        0x22 | // VK_NEXT (PageDown)
        0x23 | // VK_END
        0x24 | // VK_HOME
        0x25 | // VK_LEFT
        0x26 | // VK_UP
        0x27 | // VK_RIGHT
        0x28 | // VK_DOWN
        0x2E   // VK_DELETE
    )
}

#[inline]
fn emit_nonblocking(ev: &'static str) {
    if let Some(tx) = EVENT_TX.get() {
        let _ = tx.send(ev);
    }
}

#[inline]
fn send_timer(msg: TimerMsg) {
    if let Some(tx) = TIMER_TX.get() {
        let _ = tx.send(msg);
    }
}

fn dispatch_key_transition(vk: u16, is_down: bool, from_webview: bool) {
    if HOTKEY_PAUSED.load(Ordering::Relaxed) {
        return;
    }

    let t = now_ms();

    if is_down && is_nav_or_break_vk(vk) {
        LAST_NAV_MS.store(t, Ordering::Relaxed);
    }

    // Escape always cancels any active dictation state
    if is_down && vk == 0x1B {
        if let Ok(mut m) = MACHINE.lock() {
            let (ev, timer) = m.process_escape();
            if let Some(tm) = timer {
                send_timer(tm);
            }
            if let Some(e) = ev {
                emit_nonblocking(e);
            }
        }
        return;
    }

    let t1 = HOTKEY_VK1.load(Ordering::Relaxed);
    let t2 = HOTKEY_VK2.load(Ordering::Relaxed);
    let is_combo = t2 != UNUSED_VK;
    let m1 = vk_matches(t1, vk);
    let m2 = is_combo && vk_matches(t2, vk);
    if !m1 && !m2 {
        return;
    }

    // Deduplicate WebView2 fallback against synchronous WH_KEYBOARD_LL using an 8-slot ring buffer
    // so rapid 2-key chords never overwrite key 1 before async WebView2 IPC arrives.
    if from_webview {
        if let Ok(ring) = LL_DEDUP_RING.lock() {
            let dup = ring.iter().any(|&(rt, rvk, rdown)| {
                rvk == vk && rdown == is_down && t.saturating_sub(rt) < LL_DEDUP_WINDOW_MS
            });
            if dup {
                return;
            }
        }
    } else if let Ok(mut ring) = LL_DEDUP_RING.lock() {
        let idx = (LL_DEDUP_IDX.fetch_add(1, Ordering::Relaxed) as usize) % LL_DEDUP_SLOTS;
        ring[idx] = (t, vk, is_down);
    }

    let lock_enabled = LOCK_ENABLED.load(Ordering::Relaxed);
    if let Ok(mut m) = MACHINE.lock() {
        let (ev, timer) = m.process_key(t, t1, t2, lock_enabled, m1, m2, is_down);
        if let Some(tm) = timer {
            send_timer(tm);
        }
        if let Some(e) = ev {
            emit_nonblocking(e);
        }
    }
}

/// WebView2 fallback entry point called by the focused `main` window when `<input>` / `<textarea>`
/// holds focus. Passes exact `(vk, is_down)` into the same deduplicated state machine.
pub fn notify_from_webview_key(vk: u16, is_down: bool) {
    dispatch_key_transition(vk, is_down, true);
}

/// Legacy string event bridge (kept for tests and explicit Escape cancel from WebView2).
pub fn notify_from_webview(ev: &str) {
    if HOTKEY_PAUSED.load(Ordering::Relaxed) {
        return;
    }
    if ev == "cancel" {
        if let Ok(mut m) = MACHINE.lock() {
            m.reset();
        }
        send_timer(TimerMsg::Disarm);
        emit_nonblocking("cancel");
    }
}

#[cfg(target_os = "windows")]
pub fn start_global_hotkey_listener(app: AppHandle) {
    let (tx, rx) = mpsc::channel::<&'static str>();
    let _ = EVENT_TX.set(tx);

    let (timer_tx, timer_rx) = mpsc::channel::<TimerMsg>();
    let _ = TIMER_TX.set(timer_tx);

    // Off-hook dispatcher thread ensures ll_keyboard_proc returns in <1 us (never hits LowLevelHooksTimeout)
    std::thread::Builder::new()
        .name("ducttape-hotkey-dispatch".into())
        .spawn(move || {
            while let Ok(ev) = rx.recv() {
                let _ = app.emit("ducttape:hotkey", ev);
            }
        })
        .ok();

    // Precision sleep-based timer thread for WaitTap (620ms) and mid-dictation GraceLock (300ms)
    std::thread::Builder::new()
        .name("ducttape-hotkey-timer".into())
        .spawn(move || {
            let mut armed: Option<(u64, std::time::Instant)> = None;
            loop {
                let msg = match armed {
                    None => match timer_rx.recv() {
                        Ok(m) => Some(m),
                        Err(_) => break,
                    },
                    Some((_, deadline)) => {
                        let now = std::time::Instant::now();
                        if now >= deadline {
                            None
                        } else {
                            match timer_rx.recv_timeout(deadline - now) {
                                Ok(m) => Some(m),
                                Err(mpsc::RecvTimeoutError::Timeout) => None,
                                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        }
                    }
                };

                match msg {
                    Some(TimerMsg::ArmWaitTap { gen, duration_ms })
                    | Some(TimerMsg::ArmGraceLock { gen, duration_ms }) => {
                        armed = Some((gen, std::time::Instant::now() + Duration::from_millis(duration_ms)));
                    }
                    Some(TimerMsg::Disarm) => {
                        armed = None;
                    }
                    None => {
                        if let Some((gen, _)) = armed.take() {
                            if let Ok(mut m) = MACHINE.lock() {
                                if let Some(ev) = m.on_timer_expired(gen) {
                                    emit_nonblocking(ev);
                                }
                            }
                        }
                    }
                }
            }
        })
        .ok();

    std::thread::Builder::new()
        .name("ducttape-hotkey".into())
        .spawn(|| {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                GetMessageW, SetWindowsHookExW, UnhookWindowsHookEx, MSG, WH_KEYBOARD_LL,
            };

            unsafe {
                let hook = SetWindowsHookExW(
                    WH_KEYBOARD_LL,
                    Some(ll_keyboard_proc),
                    std::ptr::null_mut(),
                    0,
                );
                if hook.is_null() {
                    return;
                }
                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {}
                let _ = UnhookWindowsHookEx(hook);
            }
        })
        .ok();
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn ll_keyboard_proc(code: i32, wparam: usize, lparam: isize) -> isize {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, KBDLLHOOKSTRUCT, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    if code >= 0 && lparam != 0 {
        let kb = &*(lparam as *const KBDLLHOOKSTRUCT);

        // Ignore synthetic keys and pause while user is recording a new shortcut in Settings
        if (kb.flags & LLKHF_INJECTED) != 0 || HOTKEY_PAUSED.load(Ordering::Relaxed) {
            return CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam);
        }

        let vk = kb.vkCode as u16;
        let msg = wparam as u32;
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;

        if is_down || is_up {
            dispatch_key_transition(vk, is_down, false);
        }
    }

    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

#[cfg(not(target_os = "windows"))]
pub fn start_global_hotkey_listener(_app: AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    const RC: u16 = 0xA3;
    const RS: u16 = 0xA1;

    #[test]
    fn fast_ctrl_shift_shift_locks_hands_free() {
        let mut m = HotkeyMachine::new();
        // Press Right Ctrl + Right Shift at t=0
        assert_eq!(m.process_key(0, RC, RS, true, true, false, true).0, None);
        assert_eq!(m.process_key(5, RC, RS, true, false, true, true).0, Some("start"));
        // Very fast release of Shift (25ms later) while keeping Ctrl held
        let (ev, tm) = m.process_key(30, RC, RS, true, false, true, false);
        assert_eq!(ev, Some("wait"));
        assert!(matches!(tm, Some(TimerMsg::ArmWaitTap { .. })));
        // Very fast second Shift tap (20ms gap!)
        assert_eq!(m.process_key(50, RC, RS, true, false, true, true).0, Some("lock"));
        // Releasing Shift and Ctrl must keep Lock active
        assert_eq!(m.process_key(70, RC, RS, true, false, true, false).0, None);
        assert_eq!(m.process_key(80, RC, RS, true, true, false, false).0, None);
        assert!(matches!(m.state, GestureState::Locked { .. }));
    }

    #[test]
    fn slow_ctrl_shift_shift_locks_hands_free() {
        let mut m = HotkeyMachine::new();
        assert_eq!(m.process_key(0, RC, RS, true, true, false, true).0, None);
        assert_eq!(m.process_key(10, RC, RS, true, false, true, true).0, Some("start"));
        // Relaxed tap: release Shift at 290ms (held 280ms <= 340ms QUICK_TAP_MAX_MS)
        assert_eq!(m.process_key(290, RC, RS, true, false, true, false).0, Some("wait"));
        // Second Shift tap 420ms later (well inside 520ms WaitTap window)
        assert_eq!(m.process_key(710, RC, RS, true, false, true, true).0, Some("lock"));
        assert!(matches!(m.state, GestureState::Locked { .. }));
    }

    #[test]
    fn mid_dictation_hold_then_shift_tap_locks_without_losing_audio() {
        let mut m = HotkeyMachine::new();
        m.process_key(0, RC, RS, true, true, false, true);
        assert_eq!(m.process_key(10, RC, RS, true, false, true, true).0, Some("start"));
        // Hold and talk for 3 seconds, then release Shift while keeping Ctrl held
        let (ev, tm) = m.process_key(3010, RC, RS, true, false, true, false);
        assert_eq!(ev, None); // GraceLock does not cut off audio
        assert!(matches!(tm, Some(TimerMsg::ArmGraceLock { .. })));
        // Tap Shift again 180ms later -> LOCK!
        assert_eq!(m.process_key(3190, RC, RS, true, false, true, true).0, Some("lock"));
        assert!(matches!(m.state, GestureState::Locked { .. }));
    }

    #[test]
    fn normal_hold_release_finishes_immediately() {
        let mut m = HotkeyMachine::new();
        m.process_key(0, RC, RS, true, true, false, true);
        assert_eq!(m.process_key(10, RC, RS, true, false, true, true).0, Some("start"));
        // Hold 2 seconds, lift both keys together (Ctrl then Shift 20ms later) -> finishes immediately!
        assert_eq!(m.process_key(2010, RC, RS, true, true, false, false).0, None);
        assert_eq!(m.process_key(2030, RC, RS, true, false, true, false).0, Some("finish"));
        assert_eq!(m.state, GestureState::Idle);
    }

    #[test]
    fn locked_overshoot_guard_and_clean_stop() {
        let mut m = HotkeyMachine::new();
        m.process_key(0, RC, RS, true, true, false, true);
        m.process_key(5, RC, RS, true, false, true, true);
        m.process_key(25, RC, RS, true, false, true, false);
        assert_eq!(m.process_key(45, RC, RS, true, false, true, true).0, Some("lock"));
        // Bounce tap 100ms later ignored
        m.process_key(100, RC, RS, true, false, true, false);
        assert_eq!(m.process_key(145, RC, RS, true, false, true, true).0, None);
        assert!(matches!(m.state, GestureState::Locked { .. }));
        // Intentional tap 600ms later finishes cleanly
        m.process_key(200, RC, RS, true, false, true, false);
        assert_eq!(m.process_key(645, RC, RS, true, false, true, true).0, Some("finish"));
        assert_eq!(m.state, GestureState::Idle);
    }

    #[test]
    fn grace_lock_finishes_when_ctrl_released_or_timer_expires() {
        let mut m = HotkeyMachine::new();
        m.process_key(0, RC, RS, true, true, false, true);
        m.process_key(10, RC, RS, true, false, true, true);
        let (_, tm) = m.process_key(1500, RC, RS, true, false, true, false);
        let gen = match tm {
            Some(TimerMsg::ArmGraceLock { gen, .. }) => gen,
            _ => panic!("expected GraceLock"),
        };
        // Releasing Ctrl finishes immediately without waiting for timer
        assert_eq!(m.process_key(1540, RC, RS, true, true, false, false).0, Some("finish"));
        // Old timer is now ignored
        assert_eq!(m.on_timer_expired(gen), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn side_specific_modifiers_ignore_opposite_side() {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_RCONTROL, VK_RMENU, VK_RSHIFT,
        };
        assert!(vk_matches(VK_RCONTROL, VK_RCONTROL));
        assert!(!vk_matches(VK_RCONTROL, VK_LCONTROL));
        assert!(vk_matches(VK_RSHIFT, VK_RSHIFT));
        assert!(!vk_matches(VK_RSHIFT, VK_LSHIFT));
        assert!(vk_matches(VK_RMENU, VK_RMENU));
        assert!(!vk_matches(VK_RMENU, VK_LMENU));
    }

    #[test]
    fn webview_cancel_resets_state() {
        set_hotkey_paused(false);
        set_hotkey_mode("Right Ctrl + Right Shift", Some(RC), Some(RS));
        notify_from_webview("cancel");
        assert_eq!(MACHINE.lock().unwrap().state, GestureState::Idle);
    }
}
