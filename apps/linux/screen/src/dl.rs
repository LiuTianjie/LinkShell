//! Thin runtime `dlopen` / `dlsym` loader so `linkshell-screen` compiles cleanly with zero
//! hard link-time dependencies on X11, PipeWire, CUDA, NVENC, VA-API, or x264 shared libraries.

#![cfg(target_os = "linux")]

use std::ffi::{c_void, CString};

pub struct DynLib {
    handle: *mut c_void,
}

unsafe impl Send for DynLib {}
unsafe impl Sync for DynLib {}

impl DynLib {
    /// Attempts to open the first available shared library name from `candidates`.
    pub fn open_any(candidates: &[&str]) -> Option<Self> {
        for name in candidates {
            let Ok(cname) = CString::new(*name) else {
                continue;
            };
            // Pin loaded system libraries (X11 extensions, PipeWire, CUDA, EGL, VA-API, x264)
            // with RTLD_NODELETE: X11 extensions register `XESetCloseDisplay` hooks and GPU/PipeWire
            // drivers register TLS/atexit hooks that segfault if unmapped before process exit.
            let handle = unsafe {
                libc::dlopen(
                    cname.as_ptr(),
                    libc::RTLD_NOW | libc::RTLD_LOCAL | libc::RTLD_NODELETE,
                )
            };
            if !handle.is_null() {
                return Some(Self { handle });
            }
        }
        None
    }

    /// Loads a raw symbol pointer by exact C symbol name.
    pub unsafe fn symbol<T: Copy>(&self, name: &str) -> Option<T> {
        debug_assert_eq!(std::mem::size_of::<T>(), std::mem::size_of::<*mut c_void>());
        let cname = CString::new(name).ok()?;
        let ptr = libc::dlsym(self.handle, cname.as_ptr());
        if ptr.is_null() {
            None
        } else {
            Some(std::mem::transmute_copy(&ptr))
        }
    }
}

impl Drop for DynLib {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                libc::dlclose(self.handle);
            }
        }
    }
}
