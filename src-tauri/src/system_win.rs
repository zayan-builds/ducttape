use std::sync::atomic::{AtomicBool, Ordering};

static WE_MUTED_SYSTEM: AtomicBool = AtomicBool::new(false);

/// Writes or removes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Ducttape`
/// so Ducttape starts quietly in the Windows system tray on login.
#[cfg(target_os = "windows")]
pub fn set_launch_at_login(enabled: bool) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_SET_VALUE, REG_SZ,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    let subkey = to_wide(r"Software\Microsoft\Windows\CurrentVersion\Run");
    let value_name = to_wide("Ducttape");

    unsafe {
        let mut hkey: HKEY = std::ptr::null_mut();
        let status = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            KEY_SET_VALUE,
            &mut hkey,
        );
        if status != 0 {
            return Err(format!("Could not open Windows Run key (code {status})"));
        }

        let res = if enabled {
            let exe = std::env::current_exe()
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .to_string();
            let quoted = to_wide(&format!("\"{exe}\""));
            let byte_len = (quoted.len() * 2) as u32;
            let s = RegSetValueExW(
                hkey,
                value_name.as_ptr(),
                0,
                REG_SZ,
                quoted.as_ptr() as *const u8,
                byte_len,
            );
            if s == 0 {
                Ok(())
            } else {
                Err(format!("RegSetValueExW failed (code {s})"))
            }
        } else {
            let _ = RegDeleteValueW(hkey, value_name.as_ptr());
            Ok(())
        };

        RegCloseKey(hkey);
        res
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set_launch_at_login(_enabled: bool) -> Result<(), String> {
    Ok(())
}

/// State-aware Windows master audio mute using WASAPI IAudioEndpointVolume.
/// Mutes only if currently unmuted, and restores only if Ducttape was the one that muted it.
#[cfg(target_os = "windows")]
pub fn set_media_muted(mute: bool) {
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{eConsole, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    if !mute && !WE_MUTED_SYSTEM.swap(false, Ordering::SeqCst) {
        return;
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let need_uninit = hr.is_ok();

        if let Ok(enumerator) =
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
        {
            if let Ok(device) = enumerator.GetDefaultAudioEndpoint(eRender, eConsole) {
                if let Ok(vol) = device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) {
                    if mute {
                        if let Ok(already_muted) = vol.GetMute() {
                            if !already_muted.as_bool() {
                                if vol.SetMute(true, std::ptr::null()).is_ok() {
                                    WE_MUTED_SYSTEM.store(true, Ordering::SeqCst);
                                }
                            }
                        }
                    } else {
                        let _ = vol.SetMute(false, std::ptr::null());
                    }
                }
            }
        }

        if need_uninit {
            CoUninitialize();
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set_media_muted(_mute: bool) {}
