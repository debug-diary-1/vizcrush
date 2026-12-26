//! Private scratch space for temporary files.
//!
//! Level records that do not fit in memory and columns converted from a CSV
//! are derived from the user's data, and they may be written under a
//! directory other users can list (the system temporary directory, a shared
//! output directory). So they live in a directory created for the purpose:
//! only its owner can enter it (mode 0700 on Unix), its name is new (the
//! creation fails rather than adopt an existing directory or follow a link
//! planted under that name), every file in it is created exclusively (mode
//! 0600), and the whole directory is removed when the value is dropped,
//! whether the work succeeded or failed.

use std::collections::hash_map::RandomState;
use std::fs::{self, File};
use std::hash::{BuildHasher, Hasher};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

static SERIAL: AtomicU32 = AtomicU32::new(0);

/// A directory only its owner can use, removed on drop.
pub struct PrivateDir {
    path: PathBuf,
}

impl PrivateDir {
    /// Create a new directory named `.vzc-<label>-…` under `root`.
    pub fn create(root: &Path, label: &str) -> io::Result<PrivateDir> {
        let pid = std::process::id();
        // Unpredictable where the platform has randomness. Nothing rests on
        // it: an existing name is never reused, only skipped.
        let nonce = RandomState::new().build_hasher().finish();
        let mut last = None;
        for _ in 0..64 {
            let serial = SERIAL.fetch_add(1, Ordering::Relaxed);
            let path = root.join(format!(".vzc-{label}-{pid}-{nonce:016x}-{serial}"));
            match make_private_dir(&path) {
                Ok(()) => return Ok(PrivateDir { path }),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => last = Some(e),
                Err(e) => return Err(e),
            }
        }
        Err(last.unwrap_or_else(|| io::Error::other("no free scratch directory name")))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Create `name` in the directory, open for reading and writing. Fails
    /// if the name exists; never follows a link.
    pub fn create_file(&self, name: &str) -> io::Result<File> {
        let mut options = fs::OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(self.path.join(name))
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[cfg(unix)]
fn make_private_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(path)
}

#[cfg(not(unix))]
fn make_private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir(path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::PrivateDir;
    use std::fs;
    use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
    use std::os::unix::fs::PermissionsExt;

    fn mode(path: &std::path::Path) -> u32 {
        fs::symlink_metadata(path).unwrap().permissions().mode() & 0o7777
    }

    #[test]
    fn directory_and_files_are_private_exclusive_and_removed() {
        let root = std::env::temp_dir();
        let first = PrivateDir::create(&root, "test").unwrap();
        let second = PrivateDir::create(&root, "test").unwrap();
        assert_ne!(first.path(), second.path());
        assert_eq!(first.path().parent(), Some(root.as_path()));
        assert_eq!(mode(first.path()), 0o700);

        let mut file = first.create_file("level-0.bin").unwrap();
        assert_eq!(mode(&first.path().join("level-0.bin")), 0o600);
        file.write_all(b"records").unwrap();
        file.seek(SeekFrom::Start(0)).unwrap();
        let mut back = String::new();
        file.read_to_string(&mut back).unwrap();
        assert_eq!(back, "records");

        // An existing name is refused, and so is a link planted under one.
        let again = first.create_file("level-0.bin").unwrap_err();
        assert_eq!(again.kind(), ErrorKind::AlreadyExists);
        let victim = second.path().join("victim");
        fs::write(&victim, "precious").unwrap();
        std::os::unix::fs::symlink(&victim, first.path().join("planted")).unwrap();
        let planted = first.create_file("planted").unwrap_err();
        assert_eq!(planted.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&victim).unwrap(), "precious");

        let (a, b) = (first.path().to_path_buf(), second.path().to_path_buf());
        drop(file);
        drop(first);
        assert!(!a.exists());
        assert!(b.exists());
        drop(second);
        assert!(!b.exists());
    }
}
