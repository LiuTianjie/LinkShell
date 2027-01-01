//! Both platforms install the same, content-verified gzip files. Keep the
//! previous model until the replacement has been verified and synced.
use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::{
    ffi::{c_char, CStr},
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Write},
    path::Path,
};

const PACKS: &[(&str, u64, &str, u64, &str)] = include!("../vendor/models.rs");

fn valid(path: &Path, bytes: u64, expected: &str) -> io::Result<bool> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    if file.metadata()?.len() != bytes {
        return Ok(false);
    }
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()) == expected)
}

fn manage(root: &Path, cache: &Path, name: &str, action: i32) -> io::Result<bool> {
    let Some(&(file, bytes, hash, size, installed_hash)) = PACKS.iter().find(|p| p.0 == name)
    else {
        return Ok(false);
    };
    let dest = root.join(file);
    let temp = root.join(format!("{file}.installing"));
    let archive = cache.join(format!("ls-asr-{file}.gz"));
    if temp.exists() {
        fs::remove_file(&temp)?;
    }
    if action == 2 {
        if dest.exists() {
            fs::remove_file(dest)?;
        }
        return Ok(true);
    }
    if action == 0 {
        return valid(&dest, size, installed_hash);
    }
    if action != 1 || !valid(&archive, bytes, hash)? {
        return Ok(false);
    }
    fs::create_dir_all(root)?;
    let result = (|| {
        let input = BufReader::new(File::open(&archive)?);
        let mut decoder = GzDecoder::new(input).take(size + 1);
        let mut out = BufWriter::new(File::create(&temp)?);
        let written = io::copy(&mut decoder, &mut out)?;
        out.flush()?;
        if written != size || !valid(&temp, size, installed_hash)? {
            return Ok(false);
        }
        out.get_ref().sync_all()?;
        drop(out);
        fs::rename(&temp, dest)?;
        Ok(true)
    })();
    let _ = fs::remove_file(temp);
    result
}

// SAFETY: callers serialize operations and supply NUL-terminated app-private paths.
#[no_mangle]
pub unsafe extern "C" fn ls_dictation_asset(
    root: *const c_char,
    cache: *const c_char,
    name: *const c_char,
    action: i32,
) -> i32 {
    if root.is_null() || cache.is_null() || name.is_null() {
        return -1;
    }
    let root = CStr::from_ptr(root).to_string_lossy();
    let cache = CStr::from_ptr(cache).to_string_lossy();
    let name = CStr::from_ptr(name).to_string_lossy();
    manage(Path::new(&*root), Path::new(&*cache), &name, action).map_or(-1, i32::from)
}
