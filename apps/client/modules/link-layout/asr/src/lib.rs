//! The capture thread never waits for model loading, language ID or a re-decode.
//! Only the newest preview matters. The final transcript always comes from finish().
mod assets;

use std::{
    ffi::{c_char, CStr, CString},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
};
use tinyasr::{lid, Event, Models, Options, Session, Word};

type Preview = Arc<Mutex<Option<String>>>;

#[derive(Default)]
struct Transcript {
    committed: String,
    partial: String,
}

// Follow TinyASR's Word.join across event boundaries, including partials.
fn append(out: &mut String, prefix: &str, words: Vec<Word>) {
    for w in words {
        let previous = if out.is_empty() { prefix } else { out.as_str() };
        if !w.join && !previous.is_empty() && !previous.ends_with('\n') && !w.text.starts_with('\n')
        {
            out.push(' ');
        }
        out.push_str(&w.text);
    }
}

impl Transcript {
    fn apply(&mut self, events: Vec<Event>) -> bool {
        let mut changed = false;
        for event in events {
            match event {
                Event::Eou { .. } => continue, // a sentence boundary, never a microphone stop
                Event::Partial { mut open, tail } => {
                    open.extend(tail);
                    self.partial.clear();
                    append(&mut self.partial, &self.committed, open);
                }
                Event::Commit(words) => {
                    self.partial.clear();
                    append(&mut self.committed, "", words);
                }
                Event::Replace(words) => {
                    self.partial.clear();
                    self.committed.clear();
                    append(&mut self.committed, "", words);
                }
            }
            changed = true;
        }
        changed
    }
}

fn speech_pack(lang: &str) -> Option<&'static str> {
    match lang {
        "zh" | "zh-Hant" => Some("zh.tzf"),
        "en" => Some("en-ru-uk.tzf"),
        "ja" => Some("ja.tzf"),
        _ => None,
    }
}

// Android may only open a native 44.1/48 kHz stream. Keep filter context on
// both sides of each cut (10 ms is an integer number of samples at all rates).
// The normal 16 kHz path passes through without buffering or another copy.
fn normalized(audio: Receiver<(u32, Vec<f32>)>) -> impl Iterator<Item = Vec<f32>> {
    let mut rate = 16000;
    let mut pending = Vec::new();
    let mut skip = 0;
    std::iter::from_fn(move || loop {
        let next = audio.recv().ok();
        let mut tail = None;
        if next.as_ref().map(|b| b.0) != Some(rate) && !pending.is_empty() {
            tail = Some(lid::resample(&pending, rate, 16000).split_off(skip));
            pending.clear();
            skip = 0;
        }
        let Some((hz, block)) = next else { return tail };
        rate = hz;
        if rate == 16000 {
            let mut out = tail.unwrap_or_default();
            if out.is_empty() {
                return Some(block);
            }
            out.extend(block);
            return Some(out);
        }
        pending.extend(block);
        if tail.is_some() {
            return tail;
        }
        let step = rate as usize / 100;
        let units = pending.len() / step;
        if units < 3 {
            continue;
        }
        let samples = lid::resample(&pending, rate, 16000);
        let out = samples[skip..(units - 1) * 160].to_vec();
        pending.drain(..(units - 2) * step);
        skip = 160;
        return Some(out);
    })
}

fn recognize(
    dir: PathBuf,
    language: String,
    hints: String,
    audio: Receiver<(u32, Vec<f32>)>,
    preview: Preview,
    cancelled: Arc<AtomicBool>,
) -> Option<String> {
    let mut audio = normalized(audio);
    let vad = dir.join("silero_vad.onnx");
    let mut start = Vec::new();
    // The first requested candidate is also the low-confidence fallback.
    // A model can be removed between the UI check and worker startup.
    let mut candidates = Vec::new();
    if let Some(list) = language.strip_prefix("auto:") {
        for code in list.split(',') {
            if let Some(pack) = speech_pack(code) {
                if dir.join(pack).is_file() && !candidates.contains(&code) {
                    candidates.push(code);
                }
            }
        }
    }
    let lang = if candidates.len() >= 2 {
        let default = candidates[0];
        let mut detector = lid::Model::from_file(dir.join("tinylid.bin")).ok()?;
        detector.set_vad(&std::fs::read(&vad).ok()?).ok()?;
        detector.set_threads(2);
        // Keep a sliding window during leading silence. Replay the whole first
        // utterance through ASR after the language decision, including short taps.
        let mut next_check = 16000;
        for block in audio.by_ref() {
            if cancelled.load(Ordering::Relaxed) {
                return None;
            }
            start.extend(block);
            if start.len() < next_check {
                continue;
            }
            let voiced = detector.speech(&start).map_or(0, |v| v.len());
            if voiced >= 16000 || (voiced > 0 && start.len() >= 64000) {
                break;
            }
            if start.len() >= 64000 {
                start.drain(..48000);
            }
            next_check = start.len() + 6400;
        }
        detector
            .detect(&start, &candidates)
            .filter(|(_, confidence)| *confidence >= 0.55)
            .map_or_else(|| default.to_owned(), |(code, _)| code)
    } else if let Some(code) = candidates.first() {
        // A single installed language needs neither TinyLID nor its startup delay.
        (*code).to_owned()
    } else {
        language
    };
    if cancelled.load(Ordering::Relaxed) {
        return None;
    }
    let file = speech_pack(&lang)?;
    let mut models = Models::load_file(dir.join(file), vad).ok()?;
    models.set_para_file(Some(&dir.join("tinypar.tpar"))).ok()?;
    models.set_threads(2);
    let opts = Options {
        low_cpu: cfg!(target_pointer_width = "32"),
        ..Default::default()
    };
    let mut session = Session::new(&models, &lang, opts).ok()?;
    let phrases: Vec<_> = hints.lines().take(32).collect();
    if !phrases.is_empty() {
        session.set_context_phrases(&phrases, 0.0);
    }
    let mut text = Transcript::default();
    for block in std::iter::once(start).chain(audio) {
        if cancelled.load(Ordering::Relaxed) {
            return None;
        }
        if !block.is_empty() && text.apply(session.push(&block)) {
            *preview.lock().ok()? = Some(format!("{}{}", text.committed, text.partial));
        }
    }
    if cancelled.load(Ordering::Relaxed) {
        return None;
    }
    text.apply(session.finish());
    Some(text.committed)
}

pub struct LsDictation {
    sender: Option<SyncSender<(u32, Vec<f32>)>>,
    worker: Option<JoinHandle<Option<String>>>,
    cancelled: Arc<AtomicBool>,
    preview: Preview,
    text: CString,
}

// SAFETY: the platform bridges own one opaque pointer per recording, pass
// NUL-terminated UTF-8 and valid PCM slices, and release exactly once.
#[no_mangle]
pub unsafe extern "C" fn ls_dictation_new(
    dir: *const c_char,
    lang: *const c_char,
    hints: *const c_char,
) -> *mut LsDictation {
    let null = std::ptr::null_mut();
    if dir.is_null() || lang.is_null() || hints.is_null() {
        return null;
    }
    let dir = PathBuf::from(CStr::from_ptr(dir).to_string_lossy().into_owned());
    let lang = CStr::from_ptr(lang).to_string_lossy().into_owned();
    let hints = CStr::from_ptr(hints).to_string_lossy().into_owned();
    let (tx, rx) = sync_channel(192);
    let preview = Preview::default();
    let cancelled = Arc::new(AtomicBool::new(false));
    let (updates, stop) = (preview.clone(), cancelled.clone());
    let Ok(worker) = thread::Builder::new()
        .name("dictation".into())
        .stack_size(4 << 20)
        .spawn(move || recognize(dir, lang, hints, rx, updates, stop))
    else {
        return null;
    };
    Box::into_raw(Box::new(LsDictation {
        sender: Some(tx),
        worker: Some(worker),
        cancelled,
        preview,
        text: CString::default(),
    }))
}

#[no_mangle]
pub unsafe extern "C" fn ls_dictation_push(
    ptr: *mut LsDictation,
    pcm: *const f32,
    n: usize,
    rate: u32,
) -> i32 {
    let Some(handle) = ptr.as_mut() else {
        return -1;
    };
    let Some(tx) = handle.sender.as_ref() else {
        return -1;
    };
    // Fail visibly rather than silently dropping a negation or a command.
    if pcm.is_null()
        || n > 16000
        || !matches!(rate, 16000 | 44100 | 48000)
        || tx
            .try_send((rate, std::slice::from_raw_parts(pcm, n).to_vec()))
            .is_err()
    {
        return -1;
    }
    if let Some(s) = handle.preview.try_lock().ok().and_then(|mut p| p.take()) {
        handle.text = CString::new(s).unwrap_or_default();
        return 1;
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn ls_dictation_finish(ptr: *mut LsDictation) -> i32 {
    let Some(handle) = ptr.as_mut() else {
        return -1;
    };
    handle.sender.take();
    let Some(s) = handle.worker.take().and_then(|w| w.join().ok().flatten()) else {
        return -1;
    };
    handle.text = CString::new(s).unwrap_or_default();
    1
}

#[no_mangle]
pub unsafe extern "C" fn ls_dictation_text(ptr: *const LsDictation) -> *const c_char {
    (*ptr).text.as_ptr()
}

#[no_mangle]
pub unsafe extern "C" fn ls_dictation_free(ptr: *mut LsDictation) {
    if !ptr.is_null() {
        let handle = Box::from_raw(ptr);
        handle.cancelled.store(true, Ordering::Relaxed);
    }
}
