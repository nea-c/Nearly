//! Compatible download after an Explorer virtual descriptor overflow.
use crate::{local_publish, transfer_io::RemoteEntry, virtual_files::Reader};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{ErrorKind, Write},
    path::Path,
    sync::atomic::AtomicBool,
};

pub(super) fn has_overlong_descriptor(entries: &[RemoteEntry]) -> bool {
    entries.iter().any(|entry| entry.relative.encode_utf16().count() >= 260)
}

pub(super) fn download(
    entries: &[RemoteEntry], reader: &dyn Reader, parent: &Path, stop: &AtomicBool,
) -> Result<(), String> {
    crate::file_ops::check(stop)?;
    let parent = crate::file_ops::local_path(parent.to_str().ok_or("Unsupported destination path")?, true)?;
    let mut guards = Vec::new();
    for ancestor in parent.ancestors() {
        guards.push(local_publish::lock_dir(ancestor).map_err(|_| "Cannot lock selected destination folder")?);
    }
    let mut roots = HashSet::new();
    for entry in entries {
        crate::file_ops::check(stop)?;
        let root = entry.relative.split('/').next().ok_or("Remote output name unavailable")?;
        crate::file_ops::validate_creation_name(root, crate::file_ops::Side::Local)?;
        if !roots.insert(root.to_uppercase()) { continue; }
        match fs::symlink_metadata(parent.join(root)) {
            Err(e) if e.kind() == ErrorKind::NotFound => {},
            Ok(_) => return Err("A selected name already exists in the destination; nothing was overwritten".into()),
            Err(_) => return Err("Cannot inspect the selected destination".into()),
        }
    }
    // Use long-path-aware filesystem APIs. Every selected root is new;
    // create_dir and create_new also reject collisions after preflight.
    fill(&parent, entries, reader, stop)
        .map_err(|reason| format!("{reason}; no existing files overwritten; partial new files may remain in {}", parent.display()))
}

fn fill(root: &Path, entries: &[RemoteEntry], reader: &dyn Reader, stop: &AtomicBool) -> Result<(), String> {
    let mut directory_guards = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        crate::file_ops::check(stop)?;
        let mut destination = root.to_path_buf();
        for name in entry.relative.split('/') {
            crate::file_ops::validate_creation_name(name, crate::file_ops::Side::Local)?;
            destination.push(name);
        }
        if entry.attrs.is_dir() {
            fs::create_dir(&destination).map_err(|_| "Long-path download directory creation failed")?;
            directory_guards.push(local_publish::lock_dir(&destination)
                .map_err(|_| "Cannot protect long-path download directory")?);
            continue;
        }
        let expected = entry.attrs.size.ok_or("Remote stream size unavailable")?;
        let mut local = File::options().write(true).create_new(true).open(&destination)
            .map_err(|_| "Long-path download file creation failed")?;
        let mut handle = None;
        let result = (|| {
            if expected == 0 {
                let bytes = reader.read_at(index, &mut handle, 0, 0)?;
                if !bytes.is_empty() { return Err("Unexpected data for empty file".to_owned()); }
            }
            let mut offset = 0;
            while offset < expected {
                crate::file_ops::check(stop)?;
                let length = (expected - offset).min(65536) as u32;
                let bytes = reader.read_at(index, &mut handle, offset, length)?;
                if bytes.is_empty() || bytes.len() > length as usize {
                    return Err("Invalid long-path download data length".to_owned());
                }
                local.write_all(&bytes).map_err(|_| "Long-path download write failed")?;
                offset += bytes.len() as u64;
            }
            local.flush().map_err(|_| "Long-path download flush failed".to_owned())
        })();
        if let Some(handle) = handle.take() { reader.close(handle); }
        result?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh_sftp::protocol::FileAttributes;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Bytes(&'static [u8]);
    impl Reader for Bytes {
        fn read_at(&self, _: usize, _: &mut Option<Vec<u8>>, offset: u64, length: u32)
            -> Result<Vec<u8>, String> {
            let at = offset as usize;
            Ok(self.0[at..(at + length as usize).min(self.0.len())].to_vec())
        }
        fn close(&self, _: Vec<u8>) {}
        fn finish(&self) {}
        fn active(&self) -> bool { true }
    }

    #[test]
    fn generated_long_descriptor_downloads_deep_windows_paths_and_refuses_collisions() {
        let parent = std::env::temp_dir().join(format!("nearly-long-download-{}-{}",
            std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&parent).unwrap();
        let a="one".repeat(35);
        let b=format!("{a}/{}", "two".repeat(35));
        let name=format!("{b}/{}.bin", "three".repeat(17));
        let bytes = b"generated fallback content";
        let mut dir = FileAttributes::empty();
        dir.permissions = Some(0o040755);
        let mut file = FileAttributes::empty();
        file.permissions = Some(0o100644);
        file.size = Some(bytes.len() as u64);
        let entries = [
            RemoteEntry { path:"/source".into(), relative:a, attrs:dir.clone() },
            RemoteEntry { path:"/source/nested".into(), relative:b, attrs:dir },
            RemoteEntry { path:"/source/nested/test.bin".into(), relative:name.clone(), attrs:file },
        ];
        assert!(!has_overlong_descriptor(&entries[..2]));
        assert!(has_overlong_descriptor(&entries));
        assert!(crate::virtual_files::descriptor_name(&name).is_err());
        let stop = AtomicBool::new(false);
        download(&entries, &Bytes(bytes), &parent, &stop).unwrap();
        let output = name.split('/').fold(parent.clone(), |p, part| p.join(part));
        assert_eq!(fs::read(&output).unwrap(), bytes);
        assert!(download(&entries, &Bytes(b"different"), &parent, &stop)
            .unwrap_err().contains("already exists"));
        assert_eq!(fs::read(&output).unwrap(), bytes);
        let cancelled = AtomicBool::new(true);
        assert!(download(&entries, &Bytes(bytes), &parent, &cancelled).is_err());
    }
}
