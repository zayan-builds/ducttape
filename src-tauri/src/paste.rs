use arboard::Clipboard;
use std::sync::atomic::{AtomicIsize, AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

static PASTE_GEN: AtomicU64 = AtomicU64::new(0);
static LAST_HWND: AtomicIsize = AtomicIsize::new(0);

#[derive(Default)]
struct LastPasteMeta {
    at: Option<Instant>,
    ended_with_punct_or_word: bool,
}

static LAST_META: Mutex<LastPasteMeta> = Mutex::new(LastPasteMeta {
    at: None,
    ended_with_punct_or_word: false,
});

#[derive(Debug, Clone, Default)]
struct CursorContext {
    fg_id: isize,
    before: Option<String>,
    after: Option<String>,
}

/// Primary ephemeral reader via Windows UI Automation (`TextPattern2` / `TextPattern`).
/// Works across modern apps (Chrome, Edge, Electron, VS Code, Notion, Discord, Slack,
/// Win11 Notepad, Word, Firefox). Pure read-only in RAM, never stored, never logged.
#[cfg(target_os = "windows")]
fn read_cursor_uia_ephemeral() -> Option<(String, String)> {
    use windows::Win32::Foundation::{BOOL, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationTextPattern, IUIAutomationTextPattern2,
        TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start, TextUnit_Character,
        UIA_TextPattern2Id, UIA_TextPatternId,
    };

    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let should_uninit = hr == S_OK || hr == S_FALSE;
        if hr.is_err() && hr != RPC_E_CHANGED_MODE {
            return None;
        }

        let result = (|| -> Option<(String, String)> {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let elem = automation.GetFocusedElement().ok()?;

            let range = if let Ok(tp2) =
                elem.GetCurrentPatternAs::<IUIAutomationTextPattern2>(UIA_TextPattern2Id)
            {
                let mut is_active = BOOL(0);
                tp2.GetCaretRange(&mut is_active).ok()
            } else {
                None
            }
            .or_else(|| {
                let tp = elem
                    .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                    .ok()?;
                let sel = tp.GetSelection().ok()?;
                if sel.Length().ok()? > 0 {
                    sel.GetElement(0).ok()
                } else {
                    None
                }
            })?;

            let before_range = range.Clone().ok()?;
            let _ = before_range.MoveEndpointByRange(
                TextPatternRangeEndpoint_End,
                &range,
                TextPatternRangeEndpoint_Start,
            );
            let _ = before_range.MoveEndpointByUnit(
                TextPatternRangeEndpoint_Start,
                TextUnit_Character,
                -4,
            );
            let before = before_range
                .GetText(8)
                .map(|b| b.to_string())
                .unwrap_or_default();

            // Ignore UIA element placeholder/label text leaked into before_range when a box is empty
            // (matches both exact equality and short suffix slices like "eral" from "Message #general").
            let elem_name = elem
                .CurrentName()
                .map(|b| b.to_string())
                .unwrap_or_default();
            let bt = before.trim();
            let nt = elem_name.trim();
            let clean_before = if !bt.is_empty()
                && !nt.is_empty()
                && (bt == nt || (nt.len() > 4 && nt.ends_with(bt)))
            {
                String::new()
            } else {
                before
            };

            let after_range = range.Clone().ok()?;
            let _ = after_range.MoveEndpointByRange(
                TextPatternRangeEndpoint_Start,
                &range,
                TextPatternRangeEndpoint_End,
            );
            let _ = after_range.MoveEndpointByUnit(
                TextPatternRangeEndpoint_End,
                TextUnit_Character,
                4,
            );
            let after = after_range
                .GetText(8)
                .map(|b| b.to_string())
                .unwrap_or_default();

            Some((clean_before, after))
        })();

        if should_uninit {
            CoUninitialize();
        }
        result
    }
}

/// Ephemerally inspects up to 4 characters immediately before and after the caret
/// (UIA TextPattern first for modern apps, Win32 EM_GETSEL fallback for classic edit controls).
#[cfg(target_os = "windows")]
fn read_cursor_context_ephemeral() -> CursorContext {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, SendMessageW,
        GUITHREADINFO,
    };

    const EM_GETSEL: u32 = 0x00B0;
    const WM_GETTEXTLENGTH: u32 = 0x000E;
    const WM_GETTEXT: u32 = 0x000D;

    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return CursorContext::default();
        }
        let fg_id = fg as isize;

        if let Some((before, after)) = read_cursor_uia_ephemeral() {
            return CursorContext {
                fg_id,
                before: Some(before),
                after: Some(after),
            };
        }

        let tid = GetWindowThreadProcessId(fg, std::ptr::null_mut());
        if tid == 0 {
            return CursorContext {
                fg_id,
                before: None,
                after: None,
            };
        }

        let mut gti: GUITHREADINFO = std::mem::zeroed();
        gti.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
        if GetGUIThreadInfo(tid, &mut gti) == 0 || gti.hwndFocus.is_null() {
            return CursorContext {
                fg_id,
                before: None,
                after: None,
            };
        }

        let focus = gti.hwndFocus;
        let mut sel_start: u32 = 0;
        let mut sel_end: u32 = 0;
        SendMessageW(
            focus,
            EM_GETSEL,
            (&mut sel_start as *mut u32) as usize,
            (&mut sel_end as *mut u32) as isize,
        );

        let len = SendMessageW(focus, WM_GETTEXTLENGTH, 0, 0) as usize;
        if len == 0 || len > 16384 || (sel_start as usize) > len {
            return CursorContext {
                fg_id,
                before: None,
                after: None,
            };
        }

        let mut buf = vec![0u16; len + 1];
        let copied = SendMessageW(focus, WM_GETTEXT, buf.len(), buf.as_mut_ptr() as isize) as usize;
        let pos_start = (sel_start as usize).min(copied);
        let pos_end = (sel_end as usize).max(pos_start).min(copied);

        let before = String::from_utf16_lossy(&buf[pos_start.saturating_sub(4)..pos_start]);
        let after = String::from_utf16_lossy(&buf[pos_end..(pos_end + 4).min(copied)]);

        CursorContext {
            fg_id,
            before: Some(before),
            after: Some(after),
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn read_cursor_context_ephemeral() -> CursorContext {
    CursorContext::default()
}

fn should_lowercase_first(text: &str) -> bool {
    let mut chars = text.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_uppercase() {
        return false;
    }
    // Keep standalone "I" / "I'm" / "I'll" and acronyms like "CPU" / "API" / "GPU" capitalized
    match chars.next() {
        None => first != 'I',
        Some(second) => {
            if first == 'I' && (second == ' ' || second == '\'' || second == '\u{2019}') {
                return false;
            }
            second.is_lowercase()
        }
    }
}

fn has_internal_sentence_break(text: &str) -> bool {
    let trimmed = text.trim_end_matches(['.', '!', '?']);
    trimmed.contains(". ")
        || trimmed.contains("? ")
        || trimmed.contains("! ")
        || trimmed.contains('\n')
}

fn adapt_text_with_context(
    raw_text: &str,
    before: Option<&str>,
    after: Option<&str>,
    fallback_lead_space: bool,
) -> String {
    let mut text = raw_text.trim().to_string();
    if text.is_empty() {
        return text;
    }

    let first_incoming = text.chars().next();
    let starts_with_attaching_punct = matches!(
        first_incoming,
        Some('.' | ',' | '?' | '!' | ';' | ':' | ')' | ']' | '}')
    );

    let mut needs_leading_space = false;
    let mut mid_sentence_before = false;

    if let Some(b) = before {
        if let Some(ch1) = b.chars().last() {
            if !starts_with_attaching_punct
                && !ch1.is_whitespace()
                && !matches!(
                    ch1,
                    '(' | '[' | '{' | '"' | '\'' | '/' | '\\' | '\u{2018}' | '\u{201C}'
                )
            {
                needs_leading_space = true;
            }
        }
        // Scan backwards skipping only horizontal whitespace (spaces/tabs).
        // Stopping at \n / \r ensures new lines start fresh sentences.
        let sig_before = b.chars().rev().find(|c| *c != ' ' && *c != '\t');
        if let Some(sc) = sig_before {
            if sc != '\n'
                && sc != '\r'
                && !matches!(sc, '.' | '!' | '?' | '\u{3002}' | '\u{FF01}' | '\u{FF1F}')
                && (sc.is_alphanumeric()
                    || matches!(
                        sc,
                        ',' | ';'
                            | ':'
                            | '-'
                            | '\u{2014}'
                            | '\u{2013}'
                            | '('
                            | '['
                            | '{'
                            | '"'
                            | '\''
                            | '\u{201C}'
                            | '\u{2018}'
                            | '/'
                    ))
            {
                mid_sentence_before = true;
            }
        }
    } else if fallback_lead_space && !starts_with_attaching_punct {
        needs_leading_space = true;
    }

    let mut needs_trailing_space = false;
    let mut continues_after = false;

    if let Some(a) = after {
        if let Some(next1) = a.chars().next() {
            if !next1.is_whitespace()
                && !matches!(
                    next1,
                    '.' | ','
                        | '?'
                        | '!'
                        | ';'
                        | ':'
                        | ')'
                        | ']'
                        | '}'
                        | '"'
                        | '\''
                        | '\u{2019}'
                        | '\u{201D}'
                )
            {
                needs_trailing_space = true;
            }
        }
        let sig_after = a.chars().find(|c| *c != ' ' && *c != '\t');
        if let Some(sa) = sig_after {
            if sa != '\n'
                && sa != '\r'
                && (sa.is_lowercase()
                    || matches!(
                        sa,
                        ',' | '.' | ';' | ':' | '?' | '!' | ')' | ']' | '}' | '-' | '\'' | '"'
                    ))
            {
                continues_after = true;
            }
        }
    }

    // 1. Mid-sentence casing: lowercase leading capital ONLY when clearly continuing an existing sentence.
    //    Never lowercase the start of a multi-sentence utterance (e.g. "Hey dude, what's up? My name is Zayan.")
    //    because Electron/Chromium composers occasionally leak non-empty label text into UIA before-caret ranges.
    if mid_sentence_before && !has_internal_sentence_break(&text) && should_lowercase_first(&text) {
        let mut chars = text.chars();
        if let Some(first) = chars.next() {
            text = format!("{}{}", first.to_lowercase(), chars.as_str());
        }
    }

    // 2. Trailing full stop hygiene: never drop a stray period mid-sentence
    //    - Always strip a single trailing '.' if text after caret continues the sentence
    //    - Also strip a single trailing '.' when continuing mid-sentence with a single clause,
    //      letting the user decide whether to keep writing or end the sentence
    let ends_single_period = text.ends_with('.') && !text.ends_with("..");
    if ends_single_period
        && (continues_after || (mid_sentence_before && !has_internal_sentence_break(&text)))
    {
        text.pop();
    }

    // 3. Exact boundary spacing
    if needs_leading_space && !text.starts_with(char::is_whitespace) {
        text.insert(0, ' ');
    }
    if needs_trailing_space && !text.ends_with(char::is_whitespace) {
        text.push(' ');
    }

    text
}

fn adapt_text_for_cursor(raw_text: &str) -> (String, isize) {
    let ctx = read_cursor_context_ephemeral();

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let nav_ms = crate::hotkey::last_nav_key_ms();

    let mut fallback_lead_space = false;
    if ctx.before.is_none() && ctx.fg_id != 0 && LAST_HWND.load(Ordering::Relaxed) == ctx.fg_id {
        if let Ok(meta) = LAST_META.lock() {
            if let Some(at) = meta.at {
                // Only add a fallback leading space if:
                // 1) Last paste was < 18s ago in the exact same window
                // 2) No Enter/Backspace/Tab/Arrow key was pressed since that paste (prevents phantom " But yeah" after Enter!)
                let pasted_at_ms = now_ms.saturating_sub(at.elapsed().as_millis() as u64);
                let nav_interrupted = nav_ms > pasted_at_ms;
                if at.elapsed() < Duration::from_secs(18)
                    && meta.ended_with_punct_or_word
                    && !nav_interrupted
                {
                    fallback_lead_space = true;
                }
            }
        }
    }

    let text = adapt_text_with_context(
        raw_text,
        ctx.before.as_deref(),
        ctx.after.as_deref(),
        fallback_lead_space,
    );

    // Record only ephemeral non-content metadata (HWND + whether last char wasn't whitespace)
    LAST_HWND.store(ctx.fg_id, Ordering::Relaxed);
    if let Ok(mut meta) = LAST_META.lock() {
        meta.at = Some(Instant::now());
        meta.ended_with_punct_or_word = raw_text
            .chars()
            .last()
            .map(|c| !c.is_whitespace())
            .unwrap_or(false);
    }

    (text, ctx.fg_id)
}

#[cfg(target_os = "windows")]
fn send_ctrl_v_win32() -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VK_CONTROL,
        VK_LMENU, VK_LSHIFT, VK_RMENU, VK_RSHIFT, VK_V,
    };

    let make_key = |vk: u16, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { 0 },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };

    let inputs = [
        make_key(VK_LMENU, true),
        make_key(VK_RMENU, true),
        make_key(VK_LSHIFT, true),
        make_key(VK_RSHIFT, true),
        make_key(VK_CONTROL, false),
        make_key(VK_V, false),
        make_key(VK_V, true),
        make_key(VK_CONTROL, true),
    ];

    unsafe {
        let sent = SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        );
        if sent == 0 {
            return Err("Win32 SendInput failed for Ctrl+V".to_string());
        }
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn send_ctrl_v_win32() -> Result<(), String> {
    use enigo::{Direction, Enigo, Key, Keyboard, Settings};
    let mut enigo = Enigo::new(&Settings::default()).map_err(|e| e.to_string())?;
    enigo.key(Key::Control, Direction::Press).map_err(|e| e.to_string())?;
    enigo.key(Key::Unicode('v'), Direction::Click).map_err(|e| e.to_string())?;
    enigo.key(Key::Control, Direction::Release).map_err(|e| e.to_string())?;
    Ok(())
}

/// Saves the user's current clipboard, adapts spacing/casing around cursor privately in RAM,
/// writes the transcript, sends layout-independent Ctrl+V, and restores the previous clipboard.
/// Returns `(final_text, fg_hwnd)` so the silent edit learner can track user corrections.
pub fn atomic_paste_tracked(text: &str, restore_clipboard: bool) -> Result<(String, isize), String> {
    let (final_text, fg_id) = adapt_text_for_cursor(text);
    let gen = PASTE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let mut clipboard = Clipboard::new().map_err(|e| format!("Clipboard unavailable: {e}"))?;
    let previous = if restore_clipboard {
        clipboard.get_text().ok()
    } else {
        None
    };

    clipboard
        .set_text(final_text.clone())
        .map_err(|e| format!("Could not write clipboard: {e}"))?;

    thread::sleep(Duration::from_millis(24));
    send_ctrl_v_win32()?;

    if let Some(prev) = previous {
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(380));
            if PASTE_GEN.load(Ordering::SeqCst) != gen {
                return;
            }
            if let Ok(mut cb) = Clipboard::new() {
                let _ = cb.set_text(prev);
            }
        });
    }

    Ok((final_text, fg_id))
}

/// Writes text directly to the Windows clipboard from Rust (`arboard`), bypassing
/// browser/WebView2 focus restrictions (essential for the `WS_EX_NOACTIVATE` floating pill).
pub fn copy_to_clipboard(text: &str) -> Result<(), String> {
    // Advance PASTE_GEN so any pending delayed restore from a previous paste never clobbers this copy
    PASTE_GEN.fetch_add(1, Ordering::SeqCst);
    let mut clipboard = Clipboard::new().map_err(|e| format!("Clipboard unavailable: {e}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| format!("Could not write clipboard: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mid_sentence_lowercases_and_strips_trailing_period() {
        // Cursor at end of half-written sentence with trailing space
        let out = adapt_text_with_context("Check the logs.", Some("to "), Some(""), false);
        assert_eq!(out, "check the logs");

        // Cursor at end of half-written sentence WITHOUT trailing space
        let out = adapt_text_with_context("Check the logs.", Some("to"), Some(""), false);
        assert_eq!(out, " check the logs");
    }

    #[test]
    fn mid_sentence_insertion_with_following_text() {
        // "I was going to| tomorrow." -> dictate "Check the settings."
        let out = adapt_text_with_context("Check the settings.", Some("to"), Some(" tom"), false);
        assert_eq!(out, " check the settings");

        // "I was going to |tomorrow." -> dictate "Check the settings."
        let out = adapt_text_with_context("Check the settings.", Some("to "), Some("tom"), false);
        assert_eq!(out, "check the settings ");
    }

    #[test]
    fn sentence_start_preserves_capital_and_period() {
        // After period without space
        let out = adapt_text_with_context("Next sentence.", Some("end."), Some(""), false);
        assert_eq!(out, " Next sentence.");

        // After period with space
        let out = adapt_text_with_context("Next sentence.", Some("nd. "), Some(""), false);
        assert_eq!(out, "Next sentence.");

        // Empty doc or new line
        assert_eq!(
            adapt_text_with_context("Fresh start.", Some(""), Some(""), false),
            "Fresh start."
        );
        assert_eq!(
            adapt_text_with_context("Fresh start.", Some("hi\n"), Some(""), false),
            "Fresh start."
        );
    }

    #[test]
    fn preserves_pronoun_i_and_acronyms_mid_sentence() {
        assert_eq!(
            adapt_text_with_context("I'm ready.", Some("think "), Some(""), false),
            "I'm ready"
        );
        assert_eq!(
            adapt_text_with_context("GPU acceleration.", Some("uses "), Some(""), false),
            "GPU acceleration"
        );
    }

    #[test]
    fn preserves_question_and_ellipsis_and_multi_sentence() {
        assert_eq!(
            adapt_text_with_context("Really?", Some("Wait, "), Some(""), false),
            "really?"
        );
        assert_eq!(
            adapt_text_with_context("Wait...", Some("and "), Some(""), false),
            "wait..."
        );
        // Full multi-sentence utterances stay capitalized even if Chromium UIA leaks non-empty before-caret context
        assert_eq!(
            adapt_text_with_context(
                "Hey dude, what's up? My name is Zayan.",
                Some("maybe "),
                Some(""),
                false
            ),
            "Hey dude, what's up? My name is Zayan."
        );
    }
}
