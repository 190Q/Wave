use std::fs::{self, File, Metadata};
use std::io::{self, BufReader};
use std::path::Path;

#[cfg(any(target_os = "android", test))]
use std::collections::HashMap;
#[cfg(any(target_os = "android", test))]
use std::path::PathBuf;
#[cfg(any(target_os = "android", test))]
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(any(target_os = "android", test))]
type Opener = Arc<dyn Fn() -> io::Result<File> + Send + Sync>;

#[cfg(any(target_os = "android", test))]
static SOURCES: OnceLock<Mutex<HashMap<PathBuf, Opener>>> = OnceLock::new();

#[cfg(any(target_os = "android", test))]
fn sources() -> &'static Mutex<HashMap<PathBuf, Opener>> {
    SOURCES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(any(target_os = "android", test))]
#[derive(Debug)]
pub struct Registration(PathBuf);

#[cfg(any(target_os = "android", test))]
impl Drop for Registration {
    fn drop(&mut self) {
        sources().lock().unwrap_or_else(|error| error.into_inner()).remove(&self.0);
    }
}

#[cfg(any(target_os = "android", test))]
pub fn register(path: PathBuf, opener: impl Fn() -> io::Result<File> + Send + Sync + 'static) -> io::Result<Registration> {
    let mut sources = sources().lock().unwrap_or_else(|error| error.into_inner());
    match sources.entry(path.clone()) {
        std::collections::hash_map::Entry::Vacant(entry) => {
            entry.insert(Arc::new(opener));
            Ok(Registration(path))
        }
        std::collections::hash_map::Entry::Occupied(_) => Err(io::Error::new(io::ErrorKind::AlreadyExists, "audio path is already in use")),
    }
}

pub fn open(path: &Path) -> io::Result<File> {
    #[cfg(any(target_os = "android", test))]
    {
        let opener = sources().lock().unwrap_or_else(|error| error.into_inner()).get(path).cloned();
        if let Some(opener) = opener {
            return opener();
        }
    }
    File::open(path)
}

pub fn metadata(path: &Path) -> io::Result<Metadata> {
    #[cfg(any(target_os = "android", test))]
    {
        let opener = sources().lock().unwrap_or_else(|error| error.into_inner()).get(path).cloned();
        if let Some(opener) = opener {
            return opener()?.metadata();
        }
    }
    fs::metadata(path)
}

pub fn is_file(path: &Path) -> bool {
    metadata(path).is_ok_and(|metadata| metadata.is_file())
}

pub fn try_exists(path: &Path) -> io::Result<bool> {
    match metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

pub fn probe(path: &Path) -> Result<lofty::probe::Probe<BufReader<File>>, lofty::error::FileParseError> {
    let mut probe = lofty::probe::Probe::new(BufReader::new(open(path)?));
    if let Some(file_type) = lofty::file::FileType::from_path(path) {
        probe = probe.set_file_type(file_type);
    }
    Ok(probe)
}

pub fn read_tags(path: &Path) -> Result<lofty::file::TaggedFile, lofty::error::FileParseError> {
    let probe = probe(path)?;
    if path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("ogg")) {
        return probe.guess_file_type()?.read();
    }
    probe.read()
}

#[cfg(test)]
mod tests {
    use super::*;
    use lofty::prelude::TaggedFileExt;
    use std::io::{Read, Seek, SeekFrom};

    #[test]
    fn provider_backed_sources_support_independent_reads_and_tags() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("original");
        let path = dir.path().join("selected.ogg");
        fs::write(&source, include_bytes!("../../tests/fixtures/import-opus.ogg")).unwrap();
        let registration = register(path.clone(), {
            let source = source.clone();
            move || File::open(&source)
        }).unwrap();

        assert!(!path.exists());
        assert!(try_exists(&path).unwrap());
        assert_eq!(crate::identity::stamp_of(&path).unwrap(), crate::identity::stamp_of(&source).unwrap());
        assert_eq!(crate::identity::content_hash(&path).unwrap(), crate::identity::content_hash(&source).unwrap());
        let probe = probe(&path).unwrap().guess_file_type().unwrap();
        assert_eq!(probe.file_type(), Some(lofty::file::FileType::Opus));
        assert!(probe.read().is_ok());
        assert_eq!(read_tags(&path).unwrap().file_type(), lofty::file::FileType::Opus);
        let mut first = open(&path).unwrap();
        let mut second = open(&path).unwrap();
        first.seek(SeekFrom::Start(10)).unwrap();
        let mut bytes = [0; 4];
        second.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"OggS");

        drop(registration);
        assert!(!try_exists(&path).unwrap());
        assert!(open(&path).is_err());
    }
}
