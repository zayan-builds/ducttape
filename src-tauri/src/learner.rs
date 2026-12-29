use serde::Serialize;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// Silent, local-only post-dictation edit watcher ("Learn from edits").
/// Watches the text field where Ducttape just pasted for up to 10 minutes (600s),
/// waits for the user's typing to stabilize (~1.4s), extracts clean word/phrase
/// substitutions via word-level LCS anchor alignment (ignoring pure additions/deletions),
/// filters out unrelated rewrites, stopwords, homophones, and inflections using phonetic
/// + character similarity, and silently emits `ducttape:learned_corrections` to `main`.
/// Zero popups, zero network.
const WATCH_WINDOW: Duration = Duration::from_secs(600);
const POLL_INTERVAL: Duration = Duration::from_millis(850);
const STABLE_BEFORE_LEARN: Duration = Duration::from_millis(1400);
const MAX_ORIG_WORDS: usize = 3;
const MAX_NEW_WORDS: usize = 4;

static LEARN_ENABLED: AtomicBool = AtomicBool::new(true);
static ACTIVE_SESSION: Mutex<Option<WatchSession>> = Mutex::new(None);
static WORKER_STARTED: OnceLock<()> = OnceLock::new();

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct LearnedCorrection {
    pub trigger: String,
    pub expansion: String,
}

struct WatchSession {
    hwnd: isize,
    pasted: String,
    last_seen: String,
    last_change_at: Instant,
    started_at: Instant,
    emitted: HashSet<(String, String)>,
}

pub fn set_learn_enabled(enabled: bool) {
    LEARN_ENABLED.store(enabled, Ordering::SeqCst);
    if !enabled {
        if let Ok(mut g) = ACTIVE_SESSION.lock() {
            *g = None;
        }
    }
}

pub fn is_learn_enabled() -> bool {
    LEARN_ENABLED.load(Ordering::Relaxed)
}

pub fn start_watch(app: AppHandle, hwnd: isize, pasted_text: String) {
    if !LEARN_ENABLED.load(Ordering::Relaxed) || hwnd == 0 {
        return;
    }
    let clean = pasted_text.trim().to_string();
    if clean.is_empty() || clean.split_whitespace().count() == 0 {
        return;
    }

    ensure_worker(app);

    if let Ok(mut g) = ACTIVE_SESSION.lock() {
        let now = Instant::now();
        *g = Some(WatchSession {
            hwnd,
            pasted: clean,
            last_seen: String::new(),
            last_change_at: now,
            started_at: now,
            emitted: HashSet::new(),
        });
    }
}

fn ensure_worker(app: AppHandle) {
    WORKER_STARTED.get_or_init(|| {
        std::thread::Builder::new()
            .name("ducttape-edit-learner".into())
            .spawn(move || {
                loop {
                    std::thread::sleep(POLL_INTERVAL);
                    if !LEARN_ENABLED.load(Ordering::Relaxed) {
                        continue;
                    }

                    let snapshot_target = {
                        let Ok(mut g) = ACTIVE_SESSION.lock() else {
                            continue;
                        };
                        let Some(s) = g.as_ref() else {
                            continue;
                        };
                        if s.started_at.elapsed() > WATCH_WINDOW {
                            *g = None;
                            continue;
                        }
                        s.hwnd
                    };

                    // Read focused text only while the user is still inside the same target window
                    let Some(current_text) = read_focused_text_if_hwnd(snapshot_target) else {
                        continue;
                    };

                    let to_emit: Vec<LearnedCorrection> = {
                        let Ok(mut g) = ACTIVE_SESSION.lock() else {
                            continue;
                        };
                        let Some(s) = g.as_mut() else {
                            continue;
                        };
                        if s.hwnd != snapshot_target {
                            continue;
                        }
                        let now = Instant::now();
                        if current_text != s.last_seen {
                            s.last_seen = current_text;
                            s.last_change_at = now;
                            continue;
                        }
                        // Wait until the user stops actively typing so we never capture half-typed words
                        if s.last_change_at.elapsed() < STABLE_BEFORE_LEARN || s.last_seen.trim().is_empty() {
                            continue;
                        }

                        let pairs = extract_corrections(&s.pasted, &s.last_seen);
                        let mut fresh = Vec::new();
                        for p in pairs {
                            let key = (p.trigger.to_lowercase(), p.expansion.clone());
                            if s.emitted.insert(key) {
                                fresh.push(p);
                            }
                        }
                        fresh
                    };

                    if !to_emit.is_empty() {
                        let _ = app.emit_to("main", "ducttape:learned_corrections", to_emit);
                    }
                }
            })
            .ok();
    });
}

#[cfg(target_os = "windows")]
fn read_focused_text_if_hwnd(expected_hwnd: isize) -> Option<String> {
    use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationTextPattern, IUIAutomationValuePattern,
        UIA_TextPatternId, UIA_ValuePatternId,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, SendMessageW,
        GUITHREADINFO,
    };

    const WM_GETTEXTLENGTH: u32 = 0x000E;
    const WM_GETTEXT: u32 = 0x000D;

    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() || (fg as isize) != expected_hwnd {
            return None;
        }

        // Try UI Automation first (works for Chrome, Electron, VS Code, Notion, Slack, Win11 Notepad, Word)
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let should_uninit = hr == S_OK || hr == S_FALSE;
        let uia_text = if hr.is_ok() || hr == RPC_E_CHANGED_MODE {
            (|| -> Option<String> {
                let automation: IUIAutomation =
                    CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
                let elem = automation.GetFocusedElement().ok()?;
                // NEVER read password fields
                if elem.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false) {
                    return None;
                }
                if let Ok(vp) =
                    elem.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                {
                    if let Ok(val) = vp.CurrentValue() {
                        let s = val.to_string();
                        if !s.is_empty() && s.len() <= 16_000 {
                            return Some(s);
                        }
                    }
                }
                if let Ok(tp) =
                    elem.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                {
                    if let Ok(doc) = tp.DocumentRange() {
                        if let Ok(val) = doc.GetText(8_000) {
                            let s = val.to_string();
                            if !s.is_empty() {
                                return Some(s);
                            }
                        }
                    }
                }
                None
            })()
        } else {
            None
        };
        if should_uninit {
            CoUninitialize();
        }
        if uia_text.is_some() {
            return uia_text;
        }

        // Fallback: classic Win32 edit control
        let tid = GetWindowThreadProcessId(fg, std::ptr::null_mut());
        if tid == 0 {
            return None;
        }
        let mut gti: GUITHREADINFO = std::mem::zeroed();
        gti.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
        if GetGUIThreadInfo(tid, &mut gti) == 0 || gti.hwndFocus.is_null() {
            return None;
        }
        let focus = gti.hwndFocus;
        let len = SendMessageW(focus, WM_GETTEXTLENGTH, 0, 0) as usize;
        if len == 0 || len > 16_000 {
            return None;
        }
        let mut buf = vec![0u16; len + 1];
        let copied = SendMessageW(focus, WM_GETTEXT, buf.len(), buf.as_mut_ptr() as isize) as usize;
        if copied == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..copied]))
    }
}

#[cfg(not(target_os = "windows"))]
fn read_focused_text_if_hwnd(_expected_hwnd: isize) -> Option<String> {
    None
}

fn tokenize_words(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw in text.split_whitespace() {
        let trimmed = raw.trim_matches(|c: char| {
            matches!(
                c,
                ',' | ';' | ':' | '!' | '?' | '"' | '(' | ')' | '[' | ']' | '{' | '}' | '\u{201C}' | '\u{201D}'
            )
        });
        let trimmed = trimmed.trim_end_matches('.');
        if !trimmed.is_empty() {
            out.push(trimmed.to_string());
        }
    }
    out
}

const STOPWORDS_AND_HOMOPHONES: &[&str] = &[
    "a", "an", "the", "this", "that", "these", "those", "and", "but", "or", "nor", "for", "from",
    "with", "without", "into", "onto", "over", "under", "about", "after", "before", "between",
    "is", "am", "are", "was", "were", "be", "been", "being", "have", "has", "had", "do", "does",
    "did", "will", "would", "can", "could", "should", "shall", "may", "might", "must", "not",
    "no", "yes", "it", "its", "they", "them", "their", "there", "here", "where", "when", "what",
    "which", "who", "whom", "whose", "how", "why", "to", "too", "two", "in", "on", "at", "by",
    "of", "as", "if", "so", "we", "us", "our", "ours", "you", "your", "yours", "he", "him",
    "his", "she", "her", "hers", "my", "me", "mine", "all", "any", "some", "more", "most", "much",
    "many", "very", "just", "also", "then", "than", "now", "new", "old", "good", "bad", "big",
    "small", "one", "like", "know", "think", "make", "get", "go", "see", "use", "say", "want",
    "need", "right", "write", "hear", "mail", "male", "wear", "pair", "pear", "piece", "peace",
    "break", "brake", "wait", "weight", "buy", "bye", "sent", "scent", "hour", "week", "weak",
    "meet", "meat", "read", "red", "sea", "won", "son", "sun", "through", "threw", "whole",
    "hole", "site", "sight", "cite", "weather", "whether", "accept", "except", "affect", "effect",
    "lose", "loose", "quiet", "quite",
];

fn is_stopword_or_homophone(word: &str) -> bool {
    let low = word.to_lowercase();
    STOPWORDS_AND_HOMOPHONES.iter().any(|&w| w == low)
}

fn compact_alnum(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn levenshtein_chars(a: &str, b: &str) -> usize {
    let av: Vec<char> = a.chars().collect();
    let bv: Vec<char> = b.chars().collect();
    if av.is_empty() {
        return bv.len();
    }
    if bv.is_empty() {
        return av.len();
    }
    let mut prev: Vec<usize> = (0..=bv.len()).collect();
    let mut curr = vec![0usize; bv.len() + 1];
    for (i, &ac) in av.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &bc) in bv.iter().enumerate() {
            let cost = if ac == bc { 0 } else { 1 };
            curr[j + 1] = (curr[j] + 1).min(prev[j + 1] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[bv.len()]
}

fn normalized_sim(a: &str, b: &str) -> f32 {
    let max_len = a.chars().count().max(b.chars().count());
    if max_len == 0 {
        return 1.0;
    }
    let dist = levenshtein_chars(a, b);
    1.0 - (dist as f32 / max_len as f32)
}

fn count_syllables(s: &str) -> usize {
    let mut total = 0usize;
    for word in s.split_whitespace() {
        let chars: Vec<char> = word
            .chars()
            .filter(|c| c.is_ascii_alphabetic())
            .map(|c| c.to_ascii_lowercase())
            .collect();
        if chars.is_empty() {
            continue;
        }
        let mut groups = 0usize;
        let mut prev_vowel = false;
        for &c in &chars {
            let is_v = matches!(c, 'a' | 'e' | 'i' | 'o' | 'u' | 'y');
            if is_v && !prev_vowel {
                groups += 1;
            }
            prev_vowel = is_v;
        }
        // Silent trailing 'e' heuristic (e.g. "case" -> 1, "code" -> 1)
        if chars.len() > 2 && *chars.last().unwrap() == 'e' && groups > 1 {
            let second_last = chars[chars.len() - 2];
            if !matches!(second_last, 'a' | 'e' | 'i' | 'o' | 'u' | 'y' | 'l') {
                groups -= 1;
            }
        }
        total += groups.max(1);
    }
    total.max(1)
}

/// Lightweight English phonetic skeleton (Metaphone-inspired, zero deps).
/// Groups sound-alike clusters (ph->f, kn/gn->n, c/k/q, sh/ch->x, leading vowels->v)
/// so acoustic ASR misses like "whisper flow" -> "Wispr Flow", "pie torch" -> "PyTorch",
/// "on ex" -> "ONNX", and "eye phone" -> "iPhone" match cleanly while unrelated words
/// like "images" -> "email" ("vmjs" vs "vml") are rejected.
fn phonetic_skeleton(s: &str) -> String {
    let raw: String = s
        .chars()
        .filter(|c| c.is_ascii_alphabetic())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if raw.is_empty() {
        return String::new();
    }

    // Normalize common digraph prefixes and silent patterns
    let mut w = raw
        .replace("ph", "f")
        .replace("wh", "w")
        .replace("wr", "r")
        .replace("qu", "kw")
        .replace("ck", "k")
        .replace("tch", "x")
        .replace("sh", "x")
        .replace("ch", "x")
        .replace("dg", "j")
        .replace("th", "t")
        .replace("ex", "ks")
        .replace("x", "ks");
    for prefix in ["kn", "gn", "pn"] {
        if w.starts_with(prefix) {
            w = w[1..].to_string();
        }
    }

    let chars: Vec<char> = w.chars().collect();
    let mut out = String::new();
    for (i, &c) in chars.iter().enumerate() {
        let next = chars.get(i + 1).copied();
        let mapped = match c {
            'a' | 'e' | 'i' | 'o' | 'u' => {
                if i == 0 {
                    Some('v')
                } else {
                    None
                }
            }
            'y' => {
                if i == 0 {
                    Some('v')
                } else {
                    None
                }
            }
            'h' | 'w' => {
                if i == 0 {
                    Some(c)
                } else {
                    None
                }
            }
            'c' => {
                if matches!(next, Some('e' | 'i' | 'y')) {
                    Some('s')
                } else {
                    Some('k')
                }
            }
            'g' => {
                if matches!(next, Some('e' | 'i' | 'y')) {
                    Some('j')
                } else {
                    Some('k')
                }
            }
            'z' => Some('s'),
            'd' => Some('t'),
            'p' => Some('p'),
            'b' => Some('b'),
            'q' => Some('k'),
            other if other.is_ascii_alphabetic() => Some(other),
            _ => None,
        };
        if let Some(m) = mapped {
            if out.chars().last() != Some(m) {
                out.push(m);
            }
        }
    }
    out
}

fn is_simple_inflection(a: &str, b: &str) -> bool {
    let al = a.to_lowercase();
    let bl = b.to_lowercase();
    let (short, long) = if al.len() <= bl.len() {
        (al.as_str(), bl.as_str())
    } else {
        (bl.as_str(), al.as_str())
    };
    if short.len() < 3 || !long.starts_with(short) {
        return false;
    }
    let suffix = &long[short.len()..];
    matches!(suffix, "s" | "es" | "ed" | "d" | "ing" | "er" | "ers" | "ly")
}

fn is_only_first_char_cap(orig: &str, new: &str) -> bool {
    if orig.to_lowercase() != new.to_lowercase() {
        return false;
    }
    let mut oc = orig.chars();
    let mut nc = new.chars();
    let (Some(o0), Some(n0)) = (oc.next(), nc.next()) else {
        return false;
    };
    o0.is_lowercase() && n0.is_uppercase() && oc.as_str() == nc.as_str()
}

fn is_low_signal_edit(orig: &str, new: &str, at_sentence_start: bool) -> bool {
    if orig == new {
        return true;
    }
    // Reject pure punctuation changes where alphanumerics are identical and casing didn't change
    let o_alnum: String = orig.chars().filter(|c| c.is_alphanumeric() || *c == ' ').collect();
    let n_alnum: String = new.chars().filter(|c| c.is_alphanumeric() || *c == ' ').collect();
    if o_alnum == n_alnum {
        return true;
    }
    // Ignore tiny single-letter typo/noise words like "a" -> "I" unless length >= 2
    if orig.len() < 2 || new.len() < 2 {
        return true;
    }
    // Ignore URLs or huge pasted blobs
    if new.contains("http://") || new.contains("https://") || new.len() > 64 {
        return true;
    }

    let is_single_orig = !orig.contains(' ');
    let is_single_new = !new.contains(' ');
    let oc = compact_alnum(orig);
    let nc = compact_alnum(new);
    if oc.is_empty() || nc.is_empty() {
        return true;
    }

    // Exact same letters modulo spacing/casing/punctuation (e.g. "duct tape" -> "Ducttape",
    // "readme.md" -> "README.md", "next js" -> "Next.js", "cohere" -> "Cohere")
    if oc == nc {
        if is_single_orig && is_single_new {
            // Never learn stopword or sentence-start capitalization ("the" -> "The", "today" -> "Today")
            if is_stopword_or_homophone(orig) && is_only_first_char_cap(orig, new) {
                return true;
            }
            if at_sentence_start && is_only_first_char_cap(orig, new) {
                return true;
            }
        }
        return false;
    }

    // Non-ASCII scripts (Arabic, Japanese, Greek, Chinese, Korean): keep conservative char similarity
    if !oc.is_ascii() || !nc.is_ascii() {
        return normalized_sim(&oc, &nc) < 0.65;
    }

    // Never turn a single common stopword/function word/homophone into a global rewrite rule
    if is_single_orig && is_stopword_or_homophone(orig) {
        return true;
    }

    // Never learn singular<->plural or simple verb tense swaps (e.g. "feature" -> "features")
    if is_single_orig && is_single_new && is_simple_inflection(&oc, &nc) {
        return true;
    }

    // Short single-word replacements (<= 4 letters) are far too risky unless exact compact match
    // (blocks "car" -> "cat", "big" -> "bag", "mail" -> "mall", while allowing "sql" -> "SQL")
    if is_single_orig && oc.len() <= 4 {
        return true;
    }

    let char_sim = normalized_sim(&oc, &nc);
    let mut op = phonetic_skeleton(orig);
    let mut np = phonetic_skeleton(new);
    // Treat soft-g ("gee mail" -> j) and hard-g ("Gmail" -> k) as the same initial consonant
    // when both strings literally begin with 'g'.
    if oc.starts_with('g') && nc.starts_with('g') {
        if op.starts_with('j') || op.starts_with('k') {
            op.replace_range(..1, "g");
        }
        if np.starts_with('j') || np.starts_with('k') {
            np.replace_range(..1, "g");
        }
    }
    let phon_sim = normalized_sim(&op, &np);
    let syll_diff = count_syllables(orig).abs_diff(count_syllables(new));

    // Different opening sound almost always means a semantic rewrite ("email" vs "gmail", "house" vs "mouse")
    let same_lead = op.chars().next() == np.chars().next() && !op.is_empty();
    if !same_lead {
        return true;
    }

    if syll_diff > 1 {
        return true;
    }

    // Accept genuine spelling/acoustic corrections only:
    //  - strong orthographic + phonetic agreement (e.g. "whisper flow" -> "Wispr Flow", "super base" -> "Supabase")
    //  - OR very strong phonetic match with reasonable spelling overlap (e.g. "pie torch" -> "PyTorch", "eye phone" -> "iPhone")
    let strong_spelling = char_sim >= 0.68 && phon_sim >= 0.70;
    let strong_acoustic = phon_sim >= 0.80 && char_sim >= 0.45;
    !(strong_spelling || strong_acoustic)
}

/// Computes the best matching window inside `current_words` for `orig_words`, then runs
/// word-level LCS alignment to extract ONLY crisp local substitutions (ignoring pure insertions
/// and deletions so normal writing never pollutes learned snippets).
pub fn extract_corrections(original: &str, current: &str) -> Vec<LearnedCorrection> {
    let orig = tokenize_words(original);
    let curr = tokenize_words(current);

    if orig.len() < 2 || curr.len() < 2 {
        return Vec::new();
    }
    if orig == curr {
        return Vec::new();
    }

    // Limit DP table size cleanly so diffing is always <1ms
    if orig.len() > 160 || curr.len() > 500 {
        return Vec::new();
    }

    // Narrow `curr` to the subslice covering the pasted sentence (using fuzzy anchor matching)
    let window = find_matching_window(&orig, &curr);
    let sub = &curr[window.0..window.1];
    if sub.is_empty() || sub.len() > orig.len() + 24 {
        return Vec::new();
    }

    let n = orig.len();
    let m = sub.len();
    let mut dp = vec![vec![0usize; m + 1]; n + 1];

    // Match words case-insensitively during alignment so "ducttape" aligns with "Ducttape"
    for i in (0..n).rev() {
        let oi = orig[i].to_lowercase();
        for j in (0..m).rev() {
            if oi == sub[j].to_lowercase() {
                dp[i][j] = dp[i + 1][j + 1] + 1;
            } else {
                dp[i][j] = dp[i + 1][j].max(dp[i][j + 1]);
            }
        }
    }

    // Guard against totally different sentences (e.g. user cleared and wrote something unrelated)
    let lcs_len = dp[0][0];
    let matched_ratio = lcs_len as f32 / n as f32;
    if matched_ratio < 0.40 {
        return Vec::new();
    }

    // Walk LCS: only EXACT-case matches act as unchanged anchors, so phrase corrections like
    // "whisper flow" -> "Wispr Flow" stay unified as a single high-precision phrase rule
    // (never polluting the dictionary with a standalone "flow" -> "Flow" rule!).
    let mut anchors: Vec<(usize, usize)> = Vec::new();
    let mut results = Vec::new();
    let mut i = 0;
    let mut j = 0;
    while i < n && j < m {
        if orig[i].to_lowercase() == sub[j].to_lowercase() {
            if orig[i] == sub[j] {
                anchors.push((i, j));
            }
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }

    // Extract substitution gaps between consecutive anchors
    let mut prev_i = 0usize;
    let mut prev_j = 0usize;
    anchors.push((n, m));
    for (ai, aj) in anchors {
        let mut g_pi = prev_i;
        let mut g_pj = prev_j;
        // Trim leading article adjustments (e.g. "an email" -> "a gmail") so the classifier
        // evaluates the actual substituted content word ("email" vs "gmail") directly.
        while g_pi < ai && g_pj < aj {
            let ol = orig[g_pi].to_lowercase();
            let sl = sub[g_pj].to_lowercase();
            let both_article = matches!(ol.as_str(), "a" | "an") && matches!(sl.as_str(), "a" | "an");
            if both_article && (ai - g_pi) > 1 && (aj - g_pj) > 1 {
                g_pi += 1;
                g_pj += 1;
            } else {
                break;
            }
        }
        let o_len = ai - g_pi;
        let s_len = aj - g_pj;
        if o_len >= 1 && s_len >= 1 && o_len <= MAX_ORIG_WORDS && s_len <= MAX_NEW_WORDS {
            let trig = orig[g_pi..ai].join(" ");
            let exp = sub[g_pj..aj].join(" ");
            let at_sentence_start = g_pi == 0;
            if !is_low_signal_edit(&trig, &exp, at_sentence_start) {
                results.push(LearnedCorrection {
                    trigger: trig,
                    expansion: exp,
                });
            }
        }
        prev_i = ai + 1;
        prev_j = aj + 1;
    }

    results
}

fn find_matching_window(orig: &[String], curr: &[String]) -> (usize, usize) {
    if curr.len() <= orig.len() + 4 {
        return (0, curr.len());
    }
    let orig_set: HashSet<String> = orig.iter().map(|w| w.to_lowercase()).collect();
    let win_len = (orig.len() + 6).min(curr.len());
    let mut best_start = 0;
    let mut best_score = 0usize;

    for start in 0..=curr.len().saturating_sub(orig.len()) {
        let end = (start + win_len).min(curr.len());
        let mut score = 0usize;
        for w in &curr[start..end] {
            if orig_set.contains(&w.to_lowercase()) {
                score += 1;
            }
        }
        if score > best_score {
            best_score = score;
            best_start = start;
        }
    }

    let start = best_start.saturating_sub(2);
    let end = (best_start + orig.len() + 6).min(curr.len());
    (start, end)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_multiword_and_casing_corrections() {
        let pairs = extract_corrections(
            "I love building duct tape and whisper flow with readme.md",
            "I love building Ducttape and Wispr Flow with README.md",
        );
        assert!(pairs.contains(&LearnedCorrection {
            trigger: "duct tape".to_string(),
            expansion: "Ducttape".to_string(),
        }));
        assert!(pairs.contains(&LearnedCorrection {
            trigger: "whisper flow".to_string(),
            expansion: "Wispr Flow".to_string(),
        }));
        assert!(pairs.contains(&LearnedCorrection {
            trigger: "readme.md".to_string(),
            expansion: "README.md".to_string(),
        }));
    }

    #[test]
    fn ignores_pure_insertions_and_unrelated_rewrites() {
        // Pure insertion of new text at the end must NOT emit a snippet
        let pairs = extract_corrections(
            "Testing the dictation flow right now",
            "Testing the dictation flow right now and writing more sentences after it",
        );
        assert!(pairs.is_empty());

        // Totally unrelated text must NOT emit anything
        let unrelated = extract_corrections(
            "Send the quarterly report to Alex",
            "Completely different grocery shopping note about bananas",
        );
        assert!(unrelated.is_empty());
    }

    #[test]
    fn finds_correction_inside_larger_composer_text() {
        let pairs = extract_corrections(
            "verifying alongside pie torch right now",
            "Earlier paragraph talking about shaders. Okay verifying alongside PyTorch right now thanks.",
        );
        assert!(pairs.contains(&LearnedCorrection {
            trigger: "pie torch".to_string(),
            expansion: "PyTorch".to_string(),
        }));
    }

    #[test]
    fn rejects_unrelated_words_stopwords_homophones_and_inflections() {
        // Real bug reported by user: unrelated word swap must NEVER poison snippets
        assert!(extract_corrections("I sent the images earlier", "I sent the email earlier").is_empty());
        assert!(extract_corrections("Check those emails now", "Check those images now").is_empty());
        assert!(extract_corrections("I sent an email today", "I sent a gmail today").is_empty());
        assert!(extract_corrections("I will send it tomorrow", "I will draft it tomorrow").is_empty());
        assert!(extract_corrections("Look at the house over there", "Look at the mouse over there").is_empty());

        // Stopwords, homophones, short swaps, inflections, and sentence-start caps
        assert!(extract_corrections("put it over their desk", "put it over there desk").is_empty());
        assert!(extract_corrections("drive the red car home", "drive the red cat home").is_empty());
        assert!(extract_corrections("ship this feature soon", "ship this features soon").is_empty());
        assert!(extract_corrections("we walk every morning", "we walked every morning").is_empty());
        assert!(extract_corrections("building the local app", "Building the local app").is_empty());
        assert!(extract_corrections("and the model loads", "And the model loads").is_empty());
    }

    #[test]
    fn accepts_acoustic_and_brand_corrections() {
        let cases = [
            ("I grabbed my eye phone off the desk", "I grabbed my iPhone off the desk", "eye phone", "iPhone"),
            ("check my gee mail inbox right now", "check my Gmail inbox right now", "gee mail", "Gmail"),
            ("we deployed kuber netis in production", "we deployed Kubernetes in production", "kuber netis", "Kubernetes"),
            ("running the model on ex locally", "running the model ONNX locally", "on ex", "ONNX"),
            ("connect the app to super base today", "connect the app to Supabase today", "super base", "Supabase"),
            ("open the readme.md file before pushing", "open the README.md file before pushing", "readme.md", "README.md"),
        ];
        for (orig, curr, trig, exp) in cases {
            let pairs = extract_corrections(orig, curr);
            assert!(
                pairs.contains(&LearnedCorrection {
                    trigger: trig.to_string(),
                    expansion: exp.to_string(),
                }),
                "Expected {trig} -> {exp} for ({orig:?} => {curr:?}), got {pairs:?}"
            );
        }
    }
}
