use serde::Serialize;
use std::sync::Mutex;

static IN_APP_TARGET: Mutex<Option<String>> = Mutex::new(None);

pub fn set_in_app_focus_target(target: Option<String>) {
    if let Ok(mut guard) = IN_APP_TARGET.lock() {
        *guard = target.and_then(|s| {
            let trimmed = s.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        });
    }
}

pub fn get_in_app_focus_target() -> Option<String> {
    IN_APP_TARGET.lock().ok().and_then(|g| g.clone())
}

#[derive(Debug, Clone, Serialize)]
pub struct ForegroundContext {
    pub process_name: String,
    pub window_title: String,
    pub category: String,
    pub is_desktop_surface: bool,
    pub is_editable_target: bool,
    pub is_self_window: bool,
    pub in_app_target: Option<String>,
    pub focused_control: String,
}

fn is_terminal_process(p: &str) -> bool {
    matches!(
        p,
        "windowsterminal.exe"
            | "wt.exe"
            | "powershell.exe"
            | "pwsh.exe"
            | "cmd.exe"
            | "alacritty.exe"
            | "wezterm-gui.exe"
            | "mintty.exe"
            | "conhost.exe"
            | "warp.exe"
            | "hyper.exe"
    )
}

fn is_chromium_or_electron_process(p: &str) -> bool {
    matches!(
        p,
        "chrome.exe"
            | "msedge.exe"
            | "brave.exe"
            | "opera.exe"
            | "vivaldi.exe"
            | "arc.exe"
            | "firefox.exe"
            | "code.exe"
            | "cursor.exe"
            | "windsurf.exe"
            | "discord.exe"
            | "slack.exe"
            | "teams.exe"
            | "ms-teams.exe"
            | "notion.exe"
            | "obsidian.exe"
            | "electron.exe"
            | "antigravity.exe"
    )
}

fn classify_app(proc_name: &str, title: &str) -> &'static str {
    let p = proc_name.trim().to_ascii_lowercase();
    let t = title.to_ascii_lowercase();

    if is_terminal_process(p.as_str())
        || matches!(
            p.as_str(),
            "code.exe"
                | "cursor.exe"
                | "windsurf.exe"
                | "zed.exe"
                | "devenv.exe"
                | "idea64.exe"
                | "pycharm64.exe"
                | "webstorm64.exe"
                | "rider64.exe"
                | "clion64.exe"
        )
    {
        return "Code";
    }

    if matches!(
        p.as_str(),
        "outlook.exe" | "olk.exe" | "thunderbird.exe" | "hxmail.exe"
    ) || t.contains("gmail")
        || t.contains("outlook")
        || t.contains("proton mail")
        || t.contains("fastmail")
    {
        return "Mail";
    }

    if matches!(
        p.as_str(),
        "slack.exe"
            | "discord.exe"
            | "teams.exe"
            | "ms-teams.exe"
            | "whatsapp.exe"
            | "telegram.exe"
            | "signal.exe"
    ) || t.contains("slack")
        || t.contains("discord")
        || t.contains("whatsapp")
        || t.contains("telegram")
    {
        return "Chat";
    }

    "Notes"
}

/// Uses Windows UI Automation (`IUIAutomation::GetFocusedElement`) FIRST (before stale Win32 caret checks)
/// to accurately distinguish real text inputs from deselected webpage/Electron/desktop surfaces.
#[cfg(target_os = "windows")]
fn probe_uia_editable() -> Option<(bool, String)> {
    use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationValuePattern, UIA_ButtonControlTypeId,
        UIA_ComboBoxControlTypeId, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
        UIA_ProgressBarControlTypeId, UIA_ScrollBarControlTypeId, UIA_SliderControlTypeId,
        UIA_TextEditPatternId, UIA_ValuePatternId,
    };

    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let should_uninit = hr == S_OK || hr == S_FALSE;
        if hr.is_err() && hr != RPC_E_CHANGED_MODE {
            return None;
        }

        let result = (|| -> Option<(bool, String)> {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let elem = automation.GetFocusedElement().ok()?;

            let ctrl_type = elem.CurrentControlType().ok()?;
            let class_name = elem
                .CurrentClassName()
                .map(|b| b.to_string())
                .unwrap_or_default();
            let aria_role = elem
                .CurrentAriaRole()
                .map(|b| b.to_string().to_ascii_lowercase())
                .unwrap_or_default();

            let value_pattern = elem
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok();
            let value_writable = value_pattern
                .as_ref()
                .map(|p| !p.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(true))
                .unwrap_or(false);

            let has_text_edit = elem.GetCurrentPattern(UIA_TextEditPatternId).is_ok();

            let role_is_editable = matches!(
                aria_role.as_str(),
                "textbox" | "searchbox" | "combobox" | "spinbutton"
            );

            let class_low = class_name.to_ascii_lowercase();
            let class_is_native_editor = class_low.contains("richedit")
                || class_low == "edit"
                || class_low.contains("scintilla")
                || class_low.contains("_wwg")
                || class_low.contains("textinput");

            let label = format!(
                "ct={} role={} class={} val_w={} txtedit={}",
                ctrl_type.0, aria_role, class_name, value_writable, has_text_edit
            );

            // 1. Explicit Edit control (HTML <input>/<textarea>, browser URL bar, Monaco/VS Code editor, Win32 Edit)
            if ctrl_type == UIA_EditControlTypeId {
                let is_ro = value_pattern
                    .as_ref()
                    .and_then(|p| p.CurrentIsReadOnly().ok())
                    .map(|b| b.as_bool())
                    .unwrap_or(false);
                return Some((!is_ro, label));
            }

            // 2. ComboBox is editable only when ValuePattern is writable
            if ctrl_type == UIA_ComboBoxControlTypeId {
                return Some((value_writable, label));
            }

            // 3. Document control:
            //    CRITICAL: In Chrome/Edge/Electron, clicking a blank webpage focuses a Document whose
            //    ValuePattern holds the page URL (not an editable field!). Only treat Document as
            //    editable if it's a native editor (Win11 Notepad RichEditD2DPT, Word _WwG, Scintilla)
            //    OR has an explicit editable ARIA role (textbox/searchbox/combobox).
            if ctrl_type == UIA_DocumentControlTypeId {
                let editable = class_is_native_editor || role_is_editable;
                return Some((editable, label));
            }

            // 4. Non-text interactive controls
            if ctrl_type == UIA_ButtonControlTypeId
                || ctrl_type == UIA_SliderControlTypeId
                || ctrl_type == UIA_ScrollBarControlTypeId
                || ctrl_type == UIA_ProgressBarControlTypeId
            {
                return Some((false, label));
            }

            // 5. Group / Pane / Custom / Text / List / Tree:
            //    Editable only if it explicitly declares an editable ARIA role (contenteditable divs
            //    in Notion, Slack, Discord, Gmail, Antigravity), is a native editor class, or exposes
            //    TextEditPattern on a non-document/non-webarea element.
            let editable = role_is_editable
                || class_is_native_editor
                || (has_text_edit && aria_role != "document" && aria_role != "webarea");
            Some((editable, label))
        })();

        if should_uninit {
            CoUninitialize();
        }
        result
    }
}

#[cfg(target_os = "windows")]
pub fn get_foreground_context(main_window_focused: bool) -> ForegroundContext {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetGUIThreadInfo, GetWindowTextW, GetWindowThreadProcessId,
        GUITHREADINFO,
    };

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return ForegroundContext {
                process_name: String::new(),
                window_title: String::new(),
                category: "Notes".to_string(),
                is_desktop_surface: true,
                is_editable_target: false,
                is_self_window: false,
                in_app_target: None,
                focused_control: "null_hwnd".to_string(),
            };
        }

        let mut title_buf = [0u16; 512];
        let title_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
        let window_title = if title_len > 0 {
            String::from_utf16_lossy(&title_buf[..title_len as usize])
        } else {
            String::new()
        };

        let mut pid: u32 = 0;
        let tid = GetWindowThreadProcessId(hwnd, &mut pid);

        let mut process_name = String::new();
        if pid != 0 {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if !handle.is_null() {
                let mut path_buf = [0u16; 512];
                let mut size = path_buf.len() as u32;
                if QueryFullProcessImageNameW(handle, 0, path_buf.as_mut_ptr(), &mut size) != 0
                    && size > 0
                {
                    let full = String::from_utf16_lossy(&path_buf[..size as usize]);
                    if let Some(fname) = full.rsplit('\\').next() {
                        process_name = fname.to_string();
                    }
                }
                CloseHandle(handle);
            }
        }

        let category = classify_app(&process_name, &window_title).to_string();
        let p_low = process_name.to_ascii_lowercase();
        let t_low = window_title.to_ascii_lowercase();
        let is_self_window =
            main_window_focused || pid == std::process::id() || p_low.contains("ducttape");

        // Case 1: Ducttape's own window — exact deterministic React focus state
        if is_self_window {
            let app_target = get_in_app_focus_target();
            let editable = app_target.is_some();
            return ForegroundContext {
                process_name: if process_name.is_empty() {
                    "ducttape.exe".to_string()
                } else {
                    process_name
                },
                window_title,
                category,
                is_desktop_surface: !editable,
                is_editable_target: editable,
                is_self_window: true,
                in_app_target: app_target.clone(),
                focused_control: format!("self:{:?}", app_target),
            };
        }

        // Case 2: Known Windows shell non-editable surfaces (Desktop, Taskbar, Start)
        let known_shell_non_editable = p_low.is_empty()
            || p_low == "shellexperiencehost.exe"
            || p_low == "startmenuexperiencehost.exe"
            || (p_low == "explorer.exe"
                && (t_low.is_empty()
                    || t_low == "program manager"
                    || t_low == "task switching"
                    || t_low == "start"));

        if known_shell_non_editable {
            return ForegroundContext {
                process_name,
                window_title,
                category,
                is_desktop_surface: true,
                is_editable_target: false,
                is_self_window: false,
                in_app_target: None,
                focused_control: "shell_surface".to_string(),
            };
        }

        // Case 3: Terminals always accept Ctrl+V paste cleanly
        if is_terminal_process(p_low.as_str()) {
            return ForegroundContext {
                process_name,
                window_title,
                category,
                is_desktop_surface: false,
                is_editable_target: true,
                is_self_window: false,
                in_app_target: None,
                focused_control: "terminal".to_string(),
            };
        }

        // Case 4: Run Windows UI Automation FIRST (prevents stale Chromium/Electron hwndCaret
        // from lying after the user deselects a text box!)
        if let Some((uia_editable, uia_label)) = probe_uia_editable() {
            // For non-Chromium legacy Win32 apps where UIA couldn't see an Edit control,
            // allow Win32 hwndCaret as a secondary check (e.g. Explorer rename box, old Win32 controls)
            let mut final_editable = uia_editable;
            let mut final_label = uia_label;

            if !final_editable && !is_chromium_or_electron_process(p_low.as_str()) && tid != 0 {
                let mut gti: GUITHREADINFO = std::mem::zeroed();
                gti.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
                if GetGUIThreadInfo(tid, &mut gti) != 0 && !gti.hwndCaret.is_null() {
                    final_editable = true;
                    final_label = format!("{final_label}+win32_caret");
                }
            }

            return ForegroundContext {
                process_name,
                window_title,
                category,
                is_desktop_surface: !final_editable,
                is_editable_target: final_editable,
                is_self_window: false,
                in_app_target: None,
                focused_control: final_label,
            };
        }

        // Case 5: Fallback if UIA is unavailable (classic Win32 caret check)
        let mut has_win32_caret = false;
        if tid != 0 {
            let mut gti: GUITHREADINFO = std::mem::zeroed();
            gti.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
            if GetGUIThreadInfo(tid, &mut gti) != 0 && !gti.hwndCaret.is_null() {
                has_win32_caret = true;
            }
        }
        let editable = if p_low == "explorer.exe" {
            has_win32_caret
        } else {
            has_win32_caret || !is_chromium_or_electron_process(p_low.as_str())
        };

        ForegroundContext {
            process_name,
            window_title,
            category,
            is_desktop_surface: !editable,
            is_editable_target: editable,
            is_self_window: false,
            in_app_target: None,
            focused_control: format!("fallback_caret={has_win32_caret}"),
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn get_foreground_context(_main_window_focused: bool) -> ForegroundContext {
    ForegroundContext {
        process_name: String::new(),
        window_title: String::new(),
        category: "Notes".to_string(),
        is_desktop_surface: false,
        is_editable_target: true,
        is_self_window: false,
        in_app_target: None,
        focused_control: "non_windows".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_uia_foreground_probe_does_not_panic() {
        let ctx = get_foreground_context(false);
        println!(
            "LIVE_CTX proc={} editable={} desktop={} self={} ctrl={}",
            ctx.process_name,
            ctx.is_editable_target,
            ctx.is_desktop_surface,
            ctx.is_self_window,
            ctx.focused_control
        );
        assert_eq!(ctx.is_desktop_surface, !ctx.is_editable_target);
    }

    #[test]
    fn in_app_focus_target_roundtrip() {
        set_in_app_focus_target(Some("scratchpad".to_string()));
        assert_eq!(get_in_app_focus_target().as_deref(), Some("scratchpad"));
        set_in_app_focus_target(None);
        assert_eq!(get_in_app_focus_target(), None);
    }
}
