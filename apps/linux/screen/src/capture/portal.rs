//! Pure-Rust D-Bus client for:
//! 1. Standard XDG Desktop Portal (`org.freedesktop.portal.RemoteDesktop` + `ScreenCast`) with
//!    `persist_mode = 2` (`restore_token` saved in `$LINKSHELL_HOME/wayland-portal-token.json`,
//!    0600) and `cursor_mode = 4` (Metadata, falling back to Embedded) — works across GNOME,
//!    KDE Plasma, Hyprland, Sway, and COSMIC with zero Python dependency.
//! 2. Pure-Rust GNOME Mutter `org.gnome.Mutter.ScreenCast` fallback supporting connector-targeted
//!    multi-monitor capture and metadata cursor mode.

#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::os::fd::{AsRawFd, OwnedFd};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use zbus::blocking::{Connection, MessageIterator, Proxy};
use zbus::MatchRule;
use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

use crate::capture::NativePortalInput;

const PORTAL_DEST: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const PORTAL_SCREENCAST: &str = "org.freedesktop.portal.ScreenCast";
const PORTAL_REMOTE_DESKTOP: &str = "org.freedesktop.portal.RemoteDesktop";
const PORTAL_REQUEST: &str = "org.freedesktop.portal.Request";

const MUTTER_DEST: &str = "org.gnome.Mutter.ScreenCast";
const MUTTER_PATH: &str = "/org/gnome/Mutter/ScreenCast";
const MUTTER_SESSION: &str = "org.gnome.Mutter.ScreenCast.Session";
const MUTTER_STREAM: &str = "org.gnome.Mutter.ScreenCast.Stream";

static TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct PortalScreenCastSession {
    pub node_id: u32,
    pub pw_fd: Option<OwnedFd>,
    pub size: Option<(u32, u32)>,
    pub remote_desktop: Option<Arc<dyn NativePortalInput>>,
    pub keepalive: Box<dyn Send>,
}

pub struct MutterScreenCastSession {
    pub node_id: u32,
    pub keepalive: Box<dyn Send>,
}

#[derive(Default, Serialize, Deserialize)]
struct PortalTokenStore {
    restore_token: Option<String>,
}

fn token_file_path() -> PathBuf {
    let home = std::env::var("LINKSHELL_HOME").unwrap_or_else(|_| {
        let h = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_owned());
        format!("{h}/.linkshell")
    });
    PathBuf::from(home).join("wayland-portal-token.json")
}

fn load_restore_token() -> Option<String> {
    let text = std::fs::read_to_string(token_file_path()).ok()?;
    let store: PortalTokenStore = serde_json::from_str(&text).ok()?;
    store.restore_token.filter(|s| !s.trim().is_empty())
}

fn save_restore_token(token: &str) {
    if token.trim().is_empty() {
        return;
    }
    let path = token_file_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let store = PortalTokenStore {
        restore_token: Some(token.to_owned()),
    };
    if let Ok(json) = serde_json::to_string_pretty(&store) {
        if std::fs::write(&path, json).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
}

fn next_token(prefix: &str) -> String {
    let seq = TOKEN_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("linkshell_{prefix}_{}_{seq}", std::process::id())
}

fn expected_request_path(conn: &Connection, handle_token: &str) -> Result<String, String> {
    let unique = conn
        .unique_name()
        .ok_or_else(|| "D-Bus session has no unique name".to_owned())?;
    let sender = unique.as_str().trim_start_matches(':').replace('.', "_");
    Ok(format!("/org/freedesktop/portal/desktop/request/{sender}/{handle_token}"))
}

/// Calls a Portal method that returns a `Request` object path, then waits for its `Response(u, a{sv})` signal.
fn portal_call(
    conn: &Connection,
    interface: &str,
    method: &str,
    session_path: Option<&OwnedObjectPath>,
    parent_window: Option<&str>,
    mut options: HashMap<String, Value<'_>>,
    timeout: Duration,
) -> Result<HashMap<String, OwnedValue>, String> {
    let token = next_token("req");
    let req_path = expected_request_path(conn, &token)?;
    options.insert("handle_token".to_owned(), Value::from(token));

    // Subscribe BEFORE issuing the call so fast responses are never missed.
    let rule = MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .interface(PORTAL_REQUEST)
        .map_err(|e| e.to_string())?
        .member("Response")
        .map_err(|e| e.to_string())?
        .path(req_path.as_str())
        .map_err(|e| e.to_string())?
        .build();
    let iter = MessageIterator::for_match_rule(rule, conn, Some(8)).map_err(|e| e.to_string())?;

    let proxy = Proxy::new(conn, PORTAL_DEST, PORTAL_PATH, interface).map_err(|e| e.to_string())?;
    match (session_path, parent_window) {
        (None, None) => {
            let _: OwnedObjectPath = proxy.call(method, &(options,)).map_err(|e| e.to_string())?;
        }
        (Some(sp), None) => {
            let _: OwnedObjectPath = proxy.call(method, &(sp, options)).map_err(|e| e.to_string())?;
        }
        (Some(sp), Some(win)) => {
            let _: OwnedObjectPath = proxy
                .call(method, &(sp, win, options))
                .map_err(|e| e.to_string())?;
        }
        (None, Some(win)) => {
            let _: OwnedObjectPath = proxy
                .call(method, &(win, options))
                .map_err(|e| e.to_string())?;
        }
    }

    let deadline = Instant::now() + timeout;
    for msg in iter {
        if Instant::now() > deadline {
            return Err(format!("Portal {interface}.{method} timed out"));
        }
        let msg = msg.map_err(|e| e.to_string())?;
        let (code, results): (u32, HashMap<String, OwnedValue>) =
            msg.body().deserialize().map_err(|e| e.to_string())?;
        if code != 0 {
            return Err(format!("Portal {interface}.{method} rejected (code={code})"));
        }
        return Ok(results);
    }
    Err(format!("Portal {interface}.{method} stream closed unexpectedly"))
}

struct PortalKeepalive {
    conn: Connection,
    session_path: OwnedObjectPath,
}

impl Drop for PortalKeepalive {
    fn drop(&mut self) {
        if let Ok(proxy) = Proxy::new(
            &self.conn,
            PORTAL_DEST,
            self.session_path.as_str(),
            "org.freedesktop.portal.Session",
        ) {
            let _: Result<(), _> = proxy.call("Close", &());
        }
    }
}

struct PortalRemoteDesktopInput {
    conn: Mutex<Connection>,
    session_path: OwnedObjectPath,
    logged_error: AtomicBool,
}

impl PortalRemoteDesktopInput {
    fn call_void<B: serde::Serialize + zbus::zvariant::DynamicType>(&self, method: &str, body: &B) -> bool {
        let Ok(conn) = self.conn.lock() else {
            return false;
        };
        let proxy = match Proxy::new(&*conn, PORTAL_DEST, PORTAL_PATH, PORTAL_REMOTE_DESKTOP) {
            Ok(p) => p,
            Err(err) => {
                if !self.logged_error.swap(true, Ordering::Relaxed) {
                    eprintln!("Portal RemoteDesktop proxy init failed: {err}");
                }
                return false;
            }
        };
        match proxy.call::<_, _, ()>(method, body) {
            Ok(()) => true,
            Err(err) => {
                if !self.logged_error.swap(true, Ordering::Relaxed) {
                    eprintln!("Portal RemoteDesktop.{method} failed: {err}");
                }
                false
            }
        }
    }
}

impl NativePortalInput for PortalRemoteDesktopInput {
    fn notify_pointer_motion_abs(&self, stream_node: u32, x: f64, y: f64) -> bool {
        let opts: HashMap<&str, Value<'_>> = HashMap::new();
        self.call_void(
            "NotifyPointerMotionAbsolute",
            &(&self.session_path, opts, stream_node, x, y),
        )
    }

    fn notify_pointer_button(&self, button_code: i32, pressed: bool) -> bool {
        let opts: HashMap<&str, Value<'_>> = HashMap::new();
        let state: u32 = if pressed { 1 } else { 0 };
        self.call_void("NotifyPointerButton", &(&self.session_path, opts, button_code, state))
    }

    fn notify_pointer_axis(&self, dx: f64, dy: f64) -> bool {
        let mut opts: HashMap<&str, Value<'_>> = HashMap::new();
        opts.insert("finish", Value::from(true));
        self.call_void("NotifyPointerAxis", &(&self.session_path, opts, dx, dy))
    }

    fn notify_keyboard_keycode(&self, keycode: i32, pressed: bool) -> bool {
        let opts: HashMap<&str, Value<'_>> = HashMap::new();
        let state: u32 = if pressed { 1 } else { 0 };
        self.call_void("NotifyKeyboardKeycode", &(&self.session_path, opts, keycode, state))
    }

    fn notify_keyboard_keysym(&self, keysym: i32, pressed: bool) -> bool {
        let opts: HashMap<&str, Value<'_>> = HashMap::new();
        let state: u32 = if pressed { 1 } else { 0 };
        self.call_void("NotifyKeyboardKeysym", &(&self.session_path, opts, keysym, state))
    }
}

/// Opens a combined `RemoteDesktop + ScreenCast` portal session (or standalone `ScreenCast`
/// if `RemoteDesktop` is unsupported), persisting `restore_token` for prompt-free reconnects.
pub fn open_portal_screencast(
    _preferred_output: Option<&str>,
    log: &impl Fn(&str),
) -> Result<PortalScreenCastSession, String> {
    let conn = Connection::session().map_err(|e| format!("D-Bus session connect failed: {e}"))?;
    let restore = load_restore_token();

    // Try combined RemoteDesktop + ScreenCast first so one consent covers both video + native input.
    let mut use_remote_desktop = true;
    let session_handle_token = next_token("sess");
    let mut create_opts = HashMap::new();
    create_opts.insert("session_handle_token".to_owned(), Value::from(session_handle_token.clone()));

    let create_res = portal_call(
        &conn,
        PORTAL_REMOTE_DESKTOP,
        "CreateSession",
        None,
        None,
        create_opts,
        Duration::from_secs(5),
    );
    let session_path = match create_res {
        Ok(res) => extract_session_handle(&res)?,
        Err(err) => {
            log(&format!("Portal RemoteDesktop unavailable ({err}); trying ScreenCast only"));
            use_remote_desktop = false;
            let mut sc_opts = HashMap::new();
            sc_opts.insert("session_handle_token".to_owned(), Value::from(next_token("sc")));
            let res = portal_call(
                &conn,
                PORTAL_SCREENCAST,
                "CreateSession",
                None,
                None,
                sc_opts,
                Duration::from_secs(5),
            )?;
            extract_session_handle(&res)?
        }
    };

    if use_remote_desktop {
        let mut dev_opts = HashMap::new();
        dev_opts.insert("types".to_owned(), Value::from(3u32)); // 1=keyboard | 2=pointer
        dev_opts.insert("persist_mode".to_owned(), Value::from(2u32)); // persist until revoked
        if let Some(ref tok) = restore {
            dev_opts.insert("restore_token".to_owned(), Value::from(tok.as_str()));
        }
        if let Err(err) = portal_call(
            &conn,
            PORTAL_REMOTE_DESKTOP,
            "SelectDevices",
            Some(&session_path),
            None,
            dev_opts,
            Duration::from_secs(5),
        ) {
            log(&format!("Portal SelectDevices failed ({err}); continuing ScreenCast only"));
            use_remote_desktop = false;
        }
    }

    // Request Monitor sources with Metadata cursor mode (4) preferred so cursor stays crisp and separate.
    let select_ok = select_screencast_sources(&conn, &session_path, 4, restore.as_deref(), !use_remote_desktop)
        .or_else(|_| select_screencast_sources(&conn, &session_path, 2, restore.as_deref(), !use_remote_desktop));
    select_ok?;

    // Start the session (short timeout when restore_token exists; generous timeout if user prompt opens).
    let start_iface = if use_remote_desktop {
        PORTAL_REMOTE_DESKTOP
    } else {
        PORTAL_SCREENCAST
    };
    let start_timeout = if restore.is_some() {
        Duration::from_secs(12)
    } else {
        Duration::from_secs(20)
    };
    let start_res = portal_call(
        &conn,
        start_iface,
        "Start",
        Some(&session_path),
        Some(""),
        HashMap::new(),
        start_timeout,
    )?;

    if let Some(tok_val) = start_res.get("restore_token") {
        if let Ok(tok) = <&str>::try_from(tok_val) {
            save_restore_token(tok);
        }
    }

    let (node_id, size) = parse_portal_streams(&start_res)?;

    // Acquire PipeWire remote FD directly from the ScreenCast portal.
    let sc_proxy = Proxy::new(&conn, PORTAL_DEST, PORTAL_PATH, PORTAL_SCREENCAST)
        .map_err(|e| e.to_string())?;
    let empty_opts: HashMap<&str, Value<'_>> = HashMap::new();
    let pw_fd: zbus::zvariant::OwnedFd = sc_proxy
        .call("OpenPipeWireRemote", &(&session_path, empty_opts))
        .map_err(|e| format!("OpenPipeWireRemote failed: {e}"))?;
    let std_fd: OwnedFd = pw_fd.into();
    if std_fd.as_raw_fd() < 0 {
        return Err("OpenPipeWireRemote returned invalid fd".to_owned());
    }

    // Reuse the SAME D-Bus connection (`conn.clone()`) that created `session_path`:
    // xdg-desktop-portal strictly enforces that `Notify*` callers share the exact unique bus
    // sender name that owns the Portal session. Opening a fresh `Connection::session()` causes
    // every pointer and keyboard event to be silently rejected with AccessDenied.
    let remote_desktop: Option<Arc<dyn NativePortalInput>> = if use_remote_desktop {
        Some(Arc::new(PortalRemoteDesktopInput {
            conn: Mutex::new(conn.clone()),
            session_path: session_path.clone(),
            logged_error: AtomicBool::new(false),
        }) as Arc<dyn NativePortalInput>)
    } else {
        None
    };

    log(&format!(
        "Portal {} active on PipeWire node {node_id}{}",
        if use_remote_desktop { "RemoteDesktop + ScreenCast" } else { "ScreenCast" },
        size.map(|(w, h)| format!(" ({w}x{h})")).unwrap_or_default(),
    ));

    Ok(PortalScreenCastSession {
        node_id,
        pw_fd: Some(std_fd),
        size,
        remote_desktop,
        keepalive: Box::new(PortalKeepalive { conn, session_path }),
    })
}

fn select_screencast_sources(
    conn: &Connection,
    session_path: &OwnedObjectPath,
    cursor_mode: u32,
    restore_token: Option<&str>,
    include_persist: bool,
) -> Result<(), String> {
    let mut opts = HashMap::new();
    opts.insert("types".to_owned(), Value::from(1u32)); // 1 = MONITOR
    opts.insert("multiple".to_owned(), Value::from(false));
    opts.insert("cursor_mode".to_owned(), Value::from(cursor_mode));
    if include_persist {
        opts.insert("persist_mode".to_owned(), Value::from(2u32));
        if let Some(tok) = restore_token {
            opts.insert("restore_token".to_owned(), Value::from(tok));
        }
    }
    portal_call(
        conn,
        PORTAL_SCREENCAST,
        "SelectSources",
        Some(session_path),
        None,
        opts,
        Duration::from_secs(5),
    )?;
    Ok(())
}

fn extract_session_handle(results: &HashMap<String, OwnedValue>) -> Result<OwnedObjectPath, String> {
    let val = results
        .get("session_handle")
        .ok_or_else(|| "Portal CreateSession response missing session_handle".to_owned())?;
    if let Ok(path) = OwnedObjectPath::try_from(val.try_clone().map_err(|e| e.to_string())?) {
        return Ok(path);
    }
    if let Ok(s) = <&str>::try_from(val) {
        return OwnedObjectPath::try_from(s.to_owned()).map_err(|e| e.to_string());
    }
    Err("Portal session_handle has unexpected type".to_owned())
}

fn parse_portal_streams(results: &HashMap<String, OwnedValue>) -> Result<(u32, Option<(u32, u32)>), String> {
    let val = results
        .get("streams")
        .ok_or_else(|| "Portal Start response contained no streams".to_owned())?;
    let streams: Vec<(u32, HashMap<String, OwnedValue>)> =
        val.try_clone().map_err(|e| e.to_string())?.try_into().map_err(|e| format!("invalid streams payload: {e}"))?;
    let (node_id, props) = streams
        .into_iter()
        .next()
        .ok_or_else(|| "Portal Start returned empty stream list".to_owned())?;
    let size = props.get("size").and_then(|v| {
        let pair: (i32, i32) = v.try_clone().ok()?.try_into().ok()?;
        (pair.0 > 0 && pair.1 > 0).then_some((pair.0 as u32, pair.1 as u32))
    });
    Ok((node_id, size))
}

// ── Pure-Rust GNOME Mutter ScreenCast Fallback ──────────────────────────────

struct MutterKeepalive {
    conn: Connection,
    session_path: OwnedObjectPath,
}

impl Drop for MutterKeepalive {
    fn drop(&mut self) {
        if let Ok(proxy) = Proxy::new(&self.conn, MUTTER_DEST, self.session_path.as_str(), MUTTER_SESSION) {
            let _: Result<(), _> = proxy.call("Stop", &());
        }
    }
}

pub fn open_mutter_screencast(
    connector: Option<&str>,
    log: &impl Fn(&str),
) -> Result<MutterScreenCastSession, String> {
    let conn = Connection::session().map_err(|e| format!("D-Bus session connect failed: {e}"))?;
    let root = Proxy::new(&conn, MUTTER_DEST, MUTTER_PATH, MUTTER_DEST).map_err(|e| e.to_string())?;
    let empty: HashMap<&str, Value<'_>> = HashMap::new();
    let session_path: OwnedObjectPath = root
        .call("CreateSession", &(empty,))
        .map_err(|e| format!("Mutter CreateSession failed: {e}"))?;

    let sess = Proxy::new(&conn, MUTTER_DEST, session_path.as_str(), MUTTER_SESSION)
        .map_err(|e| e.to_string())?;
    let target = connector.unwrap_or("");
    // Prefer cursor-mode=2 (Metadata) for separate crisp cursor; fall back to 1 (Embedded).
    let mut props_meta: HashMap<&str, Value<'_>> = HashMap::new();
    props_meta.insert("cursor-mode", Value::from(2u32));
    let stream_path: OwnedObjectPath = match sess.call("RecordMonitor", &(target, props_meta)) {
        Ok(p) => p,
        Err(_) => {
            let mut props_emb: HashMap<&str, Value<'_>> = HashMap::new();
            props_emb.insert("cursor-mode", Value::from(1u32));
            sess.call("RecordMonitor", &(target, props_emb))
                .or_else(|_| {
                    let mut fallback: HashMap<&str, Value<'_>> = HashMap::new();
                    fallback.insert("cursor-mode", Value::from(1u32));
                    sess.call("RecordMonitor", &("", fallback))
                })
                .map_err(|e| format!("Mutter RecordMonitor failed: {e}"))?
        }
    };

    let rule = MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .interface(MUTTER_STREAM)
        .map_err(|e| e.to_string())?
        .member("PipeWireStreamAdded")
        .map_err(|e| e.to_string())?
        .path(stream_path.as_str())
        .map_err(|e| e.to_string())?
        .build();
    let iter = MessageIterator::for_match_rule(rule, &conn, Some(4)).map_err(|e| e.to_string())?;

    let _: () = sess
        .call("Start", &())
        .map_err(|e| format!("Mutter Session.Start failed: {e}"))?;
    drop(sess);
    drop(root);

    let deadline = Instant::now() + Duration::from_secs(5);
    for msg in iter {
        if Instant::now() > deadline {
            return Err("Mutter PipeWireStreamAdded timed out".to_owned());
        }
        let msg = msg.map_err(|e| e.to_string())?;
        let node_id: u32 = msg.body().deserialize().map_err(|e| e.to_string())?;
        log(&format!("Mutter ScreenCast active on PipeWire node {node_id}"));
        return Ok(MutterScreenCastSession {
            node_id,
            keepalive: Box::new(MutterKeepalive { conn, session_path }),
        });
    }
    Err("Mutter ScreenCast ended before emitting PipeWire node".to_owned())
}
