//! Changes the disk for the skills of coding apps, for the local agent, which is
//! a Node.js program and cannot do these things safely itself:
//!
//! - a move that never replaces anything, also not what came in the last instant;
//! - every change relative to an open folder, which is reached from the root of
//!   the disk without following a single link, and which has to be the very one
//!   (disk and number) that the local agent looked at.
//!
//! It decides nothing. It reads requests from its input and answers each on its
//! output, one after the other, until the input ends. A request that began is
//! brought to its end also when the local agent is killed.
//!
//! A message is a number of fields: u32 (little endian) how many, then for each
//! u32 its length and its bytes. An answer begins with `ok`, or with `error` and
//! a code: the system's name for it, or `CHANGED`: something is another thing
//! than was said, and nothing was changed. After an `error` a second field can
//! name what was made or moved all the same: after a move or an exchange with
//! another code than `CHANGED` it took place, and only that it survives a power
//! cut is not sure.

use std::ffi::{CStr, CString};
use std::io::{self, Read, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

use sha2::{Digest, Sha256};

/// A build that does not flush says so, and Clero takes it for another version: only tests ask for it. It cannot be chosen
/// while the program runs.
#[cfg(not(feature = "without-flushing"))]
const PROTOCOL: &str = "2";
#[cfg(feature = "without-flushing")]
const PROTOCOL: &str = "2 without flushing";
/// A list of files, or the largest file of a package. Copies between files do not come through here.
const MAX_MESSAGE: usize = 64 * 1024 * 1024;

#[derive(Debug)]
struct Failure {
    code: String,
    /// What was made or moved before it.
    left: Option<String>,
}
type Done<T> = Result<T, Failure>;

fn changed() -> Failure {
    failure("CHANGED")
}
fn failure(code: &str) -> Failure {
    Failure { code: code.to_string(), left: None }
}
fn last_error() -> Failure {
    from_errno(io::Error::last_os_error().raw_os_error().unwrap_or(0))
}
fn from_errno(errno: i32) -> Failure {
    let name = match errno {
        libc::EPERM => "EPERM",
        libc::ENOENT => "ENOENT",
        libc::EIO => "EIO",
        libc::EACCES => "EACCES",
        libc::EBUSY => "EBUSY",
        libc::EEXIST => "EEXIST",
        libc::EXDEV => "EXDEV",
        libc::ENOTDIR => "ENOTDIR",
        libc::EISDIR => "EISDIR",
        libc::EINVAL => "EINVAL",
        libc::ENOSPC => "ENOSPC",
        libc::EROFS => "EROFS",
        libc::ELOOP => "ELOOP",
        libc::ENOTEMPTY => "ENOTEMPTY",
        libc::EDQUOT => "EDQUOT",
        libc::ENAMETOOLONG => "ENAMETOOLONG",
        libc::ENOSYS => "ENOSYS",
        libc::ENOTTY => "ENOTTY",
        libc::EMFILE => "EMFILE",
        libc::ETXTBSY => "ETXTBSY",
        code if code == libc::ENOTSUP || code == libc::EOPNOTSUPP => "ENOTSUP",
        _ => return failure(&format!("E{errno}")),
    };
    failure(name)
}
fn check(result: i32) -> Done<i32> {
    if result < 0 { Err(last_error()) } else { Ok(result) }
}

// Looking

fn kind_of(mode: libc::mode_t) -> &'static str {
    match mode & libc::S_IFMT {
        libc::S_IFDIR => "folder",
        libc::S_IFREG => "file",
        libc::S_IFLNK => "link",
        _ => "other",
    }
}
/// The same text as `identityNow` in tree.ts.
fn identity(stat: &libc::stat) -> String {
    #[allow(clippy::unnecessary_cast)]
    let device = stat.st_dev as u64;
    format!("{}:{}:{}", kind_of(stat.st_mode), device, stat.st_ino)
}
fn stat_of(file: &OwnedFd) -> Done<libc::stat> {
    let mut stat = MaybeUninit::<libc::stat>::uninit();
    check(unsafe { libc::fstat(file.as_raw_fd(), stat.as_mut_ptr()) })?;
    Ok(unsafe { stat.assume_init() })
}
fn stat_at(folder: &OwnedFd, name: &CStr) -> Done<libc::stat> {
    let mut stat = MaybeUninit::<libc::stat>::uninit();
    check(unsafe { libc::fstatat(folder.as_raw_fd(), name.as_ptr(), stat.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW) })?;
    Ok(unsafe { stat.assume_init() })
}
fn open_at(folder: &OwnedFd, name: &CStr, flags: i32, mode: libc::c_uint) -> Done<OwnedFd> {
    let file = check(unsafe { libc::openat(folder.as_raw_fd(), name.as_ptr(), flags | libc::O_NOFOLLOW | libc::O_CLOEXEC, mode) })?;
    Ok(unsafe { OwnedFd::from_raw_fd(file) })
}

/// Only to go through: a folder can be closed to reading and still be a way.
#[cfg(target_os = "linux")]
const THROUGH: i32 = libc::O_PATH;
#[cfg(target_os = "macos")]
const THROUGH: i32 = 0x4000_0000; // O_SEARCH, which is O_EXEC of a folder

/// The folder in which this entry is, open, and its name in there. From the root
/// of the disk down, one part after the other, and through no link: so the folder
/// is the one of this path, and stays it whatever is moved from now on.
struct Place {
    folder: OwnedFd,
    name: CString,
}
fn place(path: &[u8], expected: &[u8]) -> Done<Place> {
    let mut parts: Vec<&[u8]> = path.split(|byte| *byte == b'/').collect();
    if parts.len() < 2 || !parts[0].is_empty() || parts[1..].iter().any(|part| part.is_empty() || *part == b"." || *part == b"..") {
        return Err(failure("EINVAL"));
    }
    let name = text(parts.pop().unwrap())?;
    let start = check(unsafe { libc::open(c"/".as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) })?;
    let mut folder = unsafe { OwnedFd::from_raw_fd(start) };
    let last = parts.len() - 1;
    for (index, part) in parts.iter().enumerate().skip(1) {
        let part = text(part)?;
        let through = || open_at(&folder, &part, THROUGH | libc::O_DIRECTORY, 0);
        // The last one is flushed too, which needs more than to go through.
        let next = if index == last { open_at(&folder, &part, libc::O_RDONLY | libc::O_DIRECTORY, 0) } else { through().or_else(|_| open_at(&folder, &part, libc::O_RDONLY | libc::O_DIRECTORY, 0)) };
        folder = next.map_err(|error| if ["ELOOP", "ENOTDIR", "ENOENT"].contains(&error.code.as_str()) { changed() } else { error })?;
    }
    if identity(&stat_of(&folder)?).as_bytes() != expected {
        return Err(changed());
    }
    Ok(Place { folder, name })
}
fn text(bytes: &[u8]) -> Done<CString> {
    CString::new(bytes).map_err(|_| failure("EINVAL"))
}
impl Place {
    fn is(&self, expected: &[u8]) -> Done<libc::stat> {
        match stat_at(&self.folder, &self.name) {
            Ok(stat) if identity(&stat).as_bytes() == expected => Ok(stat),
            Ok(_) => Err(changed()),
            Err(error) if error.code == "ENOENT" => Err(changed()),
            Err(error) => Err(error),
        }
    }

    /// A file with these rights and this SHA-256, read through this very name.
    fn is_file(&self, expected: &[u8], mode: u32, value: &[u8]) -> Done<()> {
        let stat = self.is(expected)?;
        #[allow(clippy::unnecessary_cast)]
        if !expected.starts_with(b"file:") || (stat.st_mode as u32) & 0o7777 != mode {
            return Err(changed());
        }
        let file = open_at(&self.folder, &self.name, libc::O_RDONLY | libc::O_NONBLOCK, 0)?;
        if identity(&stat_of(&file)?).as_bytes() != expected {
            return Err(changed());
        }
        let mut file = std::fs::File::from(file);
        if read_all(&mut file, |_| Ok(()))?.as_bytes() != value { Err(changed()) } else { Ok(()) }
    }
}

fn from_io(error: io::Error) -> Failure {
    from_errno(error.raw_os_error().unwrap_or(0))
}
/// The SHA-256 of all of it, which `each` gets part by part.
fn read_all(file: &mut std::fs::File, mut each: impl FnMut(&[u8]) -> io::Result<()>) -> Done<String> {
    let mut hash = Sha256::new();
    let mut part = vec![0u8; 256 * 1024];
    loop {
        let length = file.read(&mut part).map_err(from_io)?;
        if length == 0 {
            return Ok(hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect());
        }
        hash.update(&part[..length]);
        each(&part[..length]).map_err(from_io)?;
    }
}

// Changing

/// The two ways to have something on the disk for good. Some file systems cannot flush a folder, or do not know the
/// thorough way of macOS: only that is no failure. A file that cannot be flushed is one.
fn is_unknown_way(code: &str) -> bool {
    ["EINVAL", "ENOTSUP", "ENOTTY"].contains(&code)
}
fn flushed(is_folder: bool, thorough: impl FnOnce() -> Option<Done<()>>, plain: impl FnOnce() -> Done<()>) -> Done<()> {
    match thorough() {
        Some(Err(error)) if !is_unknown_way(&error.code) => return Err(error),
        Some(Ok(())) => return Ok(()),
        _ => {}
    }
    match plain() {
        Err(error) if is_folder && is_unknown_way(&error.code) => Ok(()),
        result => result,
    }
}

struct Disk {
    /// The code of every flush from here on, as of a disk that is broken.
    #[cfg(test)]
    broken: Option<&'static str>,
    /// What another program does in the instant between the last look and the call to the system.
    #[cfg(test)]
    meanwhile: Option<Box<dyn Fn()>>,
}

impl Disk {
    fn new() -> Disk {
        Disk {
            #[cfg(test)]
            broken: None,
            #[cfg(test)]
            meanwhile: None,
        }
    }

    /// Nothing at all, but in the tests below.
    fn instant(&self) {
        #[cfg(test)]
        if let Some(act) = &self.meanwhile {
            act();
        }
    }

    fn flush(&self, file: &OwnedFd) -> Done<()> {
        #[cfg(test)]
        if let Some(code) = self.broken {
            return Err(failure(code));
        }
        if cfg!(feature = "without-flushing") {
            return Ok(());
        }
        let is_folder = kind_of(stat_of(file)?.st_mode) == "folder";
        #[cfg(target_os = "macos")]
        let thorough = || Some(check(unsafe { libc::fcntl(file.as_raw_fd(), libc::F_FULLFSYNC) }).map(|_| ()));
        #[cfg(not(target_os = "macos"))]
        let thorough = || None;
        flushed(is_folder, thorough, || check(unsafe { libc::fsync(file.as_raw_fd()) }).map(|_| ()))
    }

    fn make_folder(&self, path: &[u8], parent: &[u8], mode: u32) -> Done<String> {
        let at = place(path, parent)?;
        // With its rights at once: to set them afterwards could meet another folder.
        check(unsafe { libc::mkdirat(at.folder.as_raw_fd(), at.name.as_ptr(), mode as libc::mode_t) })?;
        Ok(identity(&stat_at(&at.folder, &at.name)?))
    }

    fn create(&self, path: &[u8], parent: &[u8], mode: u32, fill: impl FnOnce(&mut std::fs::File) -> Done<()>) -> Done<String> {
        let at = place(path, parent)?;
        let made = open_at(&at.folder, &at.name, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL, mode as libc::c_uint)?;
        let id = identity(&stat_of(&made)?);
        let mut file = std::fs::File::from(made);
        let written = fill(&mut file);
        let made = OwnedFd::from(file);
        let finished = written.and_then(|()| self.flush(&made));
        finished.map_err(|mut error| {
            // A full disk needs the room. Its name stays: whoever asked for it knows that it is theirs.
            unsafe { libc::ftruncate(made.as_raw_fd(), 0) };
            error.left = Some(id.clone());
            error
        })?;
        Ok(id)
    }

    /// Only when what is copied has this SHA-256: somebody can be writing into it.
    #[allow(clippy::too_many_arguments)]
    fn copy(&self, from: &[u8], from_parent: &[u8], id: &[u8], to: &[u8], to_parent: &[u8], mode: u32, value: &[u8]) -> Done<String> {
        let source = place(from, from_parent)?;
        source.is(id)?;
        let file = open_at(&source.folder, &source.name, libc::O_RDONLY | libc::O_NONBLOCK, 0)?;
        if identity(&stat_of(&file)?).as_bytes() != id || !id.starts_with(b"file:") {
            return Err(changed());
        }
        let mut input = std::fs::File::from(file);
        self.create(to, to_parent, mode, |output| if read_all(&mut input, |part| output.write_all(part))?.as_bytes() == value { Ok(()) } else { Err(changed()) })
    }

    fn make_link(&self, target: &[u8], path: &[u8], parent: &[u8]) -> Done<String> {
        let at = place(path, parent)?;
        let target = text(target)?;
        check(unsafe { libc::symlinkat(target.as_ptr(), at.folder.as_raw_fd(), at.name.as_ptr()) })?;
        Ok(identity(&stat_at(&at.folder, &at.name)?))
    }

    /// Exactly this entry, to a name that is free. When another one came to be moved in the last instant, it goes back at
    /// once, which replaces nothing either; only when that is not possible the answer names it, and it stays where it is.
    fn move_entry(&self, from: &[u8], from_parent: &[u8], id: &[u8], to: &[u8], to_parent: &[u8]) -> Done<()> {
        let (source, target) = (place(from, from_parent)?, place(to, to_parent)?);
        source.is(id)?;
        self.instant();
        rename(&source, &target, Rename::Exclusive)?;
        let arrived = identity(&stat_at(&target.folder, &target.name)?);
        if arrived.as_bytes() != id {
            return Err(match rename(&target, &source, Rename::Exclusive) {
                Ok(()) => changed(),
                Err(_) => Failure { code: "CHANGED".into(), left: Some(arrived) },
            });
        }
        let flushed = self.flush(&target.folder).and_then(|()| self.flush(&source.folder));
        flushed.map_err(|mut error| { error.left = Some(arrived); error })
    }

    /// The two change places, each of them the very one that was said, and what is replaced with the content and the rights
    /// that were said: also a file that was only written into is another one. Else they change back. So whatever was there
    /// is still there afterwards.
    #[allow(clippy::too_many_arguments)]
    fn exchange(&self, from: &[u8], from_parent: &[u8], id: &[u8], to: &[u8], to_parent: &[u8], replaced: &[u8], mode: u32, value: &[u8]) -> Done<()> {
        let (source, target) = (place(from, from_parent)?, place(to, to_parent)?);
        source.is(id)?;
        target.is_file(replaced, mode, value)?;
        self.instant();
        rename(&source, &target, Rename::Exchange)?;
        // `source` is where the old one is now.
        if target.is(id).is_err() || source.is_file(replaced, mode, value).is_err() {
            return Err(match rename(&source, &target, Rename::Exchange) {
                Ok(()) => changed(),
                Err(_) => Failure { code: "CHANGED".into(), left: Some(String::from_utf8_lossy(id).into_owned()) },
            });
        }
        let flushed = self.flush(&target.folder).and_then(|()| self.flush(&source.folder));
        flushed.map_err(|mut error| { error.left = Some(String::from_utf8_lossy(id).into_owned()); error })
    }

    /// `value`: of a file its SHA-256, of a link what is written in it. Everything is compared in the open folder, and the
    /// last look is the call right before the deletion.
    fn remove_file(&self, path: &[u8], parent: &[u8], id: &[u8], mode: u32, value: &[u8]) -> Done<()> {
        let at = place(path, parent)?;
        let before = at.is(id)?;
        if id.starts_with(b"link:") {
            let mut target = vec![0u8; 4096];
            let length = unsafe { libc::readlinkat(at.folder.as_raw_fd(), at.name.as_ptr(), target.as_mut_ptr().cast(), target.len()) };
            if length < 0 {
                return Err(last_error());
            }
            if &target[..length as usize] != value {
                return Err(changed());
            }
        } else if id.starts_with(b"file:") {
            at.is_file(id, mode, value)?;
        } else {
            return Err(failure("EINVAL"));
        }
        let now = at.is(id)?;
        if (now.st_ctime, now.st_ctime_nsec, now.st_size) != (before.st_ctime, before.st_ctime_nsec, before.st_size) {
            return Err(changed());
        }
        check(unsafe { libc::unlinkat(at.folder.as_raw_fd(), at.name.as_ptr(), 0) }).map(|_| ())
    }

    /// Only an empty one: the system refuses anything else.
    fn remove_folder(&self, path: &[u8], parent: &[u8], id: &[u8]) -> Done<()> {
        let at = place(path, parent)?;
        at.is(id)?;
        check(unsafe { libc::unlinkat(at.folder.as_raw_fd(), at.name.as_ptr(), libc::AT_REMOVEDIR) }).map(|_| ())
    }

    fn set_mode(&self, path: &[u8], parent: &[u8], id: &[u8], mode: u32) -> Done<()> {
        let at = place(path, parent)?;
        at.is(id)?;
        let flags = if id.starts_with(b"folder:") { libc::O_RDONLY | libc::O_DIRECTORY } else { libc::O_RDONLY | libc::O_NONBLOCK };
        let entry = open_at(&at.folder, &at.name, flags, 0)?;
        if identity(&stat_of(&entry)?).as_bytes() != id {
            return Err(changed());
        }
        check(unsafe { libc::fchmod(entry.as_raw_fd(), mode as libc::mode_t) }).map(|_| ())
    }

    /// After it, names made, moved or removed in the folder survive a power cut. A move does it itself.
    fn flush_folder(&self, path: &[u8], parent: &[u8], id: &[u8]) -> Done<()> {
        let at = place(path, parent)?;
        let folder = open_at(&at.folder, &at.name, libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
        if identity(&stat_of(&folder)?).as_bytes() != id {
            return Err(changed());
        }
        self.flush(&folder)
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Rename {
    /// Fails when the name is taken, by whatever and since whenever.
    Exclusive,
    Exchange,
}
/// There is no other way here to move something. A disk that cannot do it is told so: `UNSUPPORTED`.
fn rename(from: &Place, to: &Place, how: Rename) -> Done<()> {
    #[cfg(target_os = "macos")]
    let result = {
        let flags = if how == Rename::Exclusive { libc::RENAME_EXCL } else { libc::RENAME_SWAP };
        unsafe { libc::renameatx_np(from.folder.as_raw_fd(), from.name.as_ptr(), to.folder.as_raw_fd(), to.name.as_ptr(), flags) }
    };
    #[cfg(target_os = "linux")]
    let result = {
        let flags = if how == Rename::Exclusive { libc::RENAME_NOREPLACE } else { libc::RENAME_EXCHANGE };
        unsafe { libc::syscall(libc::SYS_renameat2, from.folder.as_raw_fd(), from.name.as_ptr(), to.folder.as_raw_fd(), to.name.as_ptr(), flags) as i32 }
    };
    check(result).map(|_| ()).map_err(|error| if ["ENOTSUP", "ENOSYS", "EINVAL"].contains(&error.code.as_str()) { failure("UNSUPPORTED") } else { error })
}

// Messages

fn read_message(input: &mut impl Read) -> io::Result<Option<Vec<Vec<u8>>>> {
    let mut number = [0u8; 4];
    if let Err(error) = input.read_exact(&mut number) {
        return if error.kind() == io::ErrorKind::UnexpectedEof { Ok(None) } else { Err(error) };
    }
    let count = u32::from_le_bytes(number) as usize;
    if count == 0 || count > 16 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut total = 0;
    let mut fields = Vec::with_capacity(count);
    for _ in 0..count {
        input.read_exact(&mut number)?;
        let length = u32::from_le_bytes(number) as usize;
        total += length;
        if total > MAX_MESSAGE {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut field = vec![0u8; length];
        input.read_exact(&mut field)?;
        fields.push(field);
    }
    Ok(Some(fields))
}
fn write_message(output: &mut impl Write, fields: &[&str]) -> io::Result<()> {
    let mut message = (fields.len() as u32).to_le_bytes().to_vec();
    for field in fields {
        message.extend((field.len() as u32).to_le_bytes());
        message.extend(field.as_bytes());
    }
    output.write_all(&message)?;
    output.flush()
}

fn answer(disk: &Disk, fields: &[Vec<u8>]) -> Done<String> {
    let bits = |value: &[u8]| std::str::from_utf8(value).ok().and_then(|value| u32::from_str_radix(value, 8).ok()).filter(|mode| *mode <= 0o7777).ok_or_else(|| failure("EINVAL"));
    let nothing = |_: ()| String::new();
    let all: Vec<&[u8]> = fields.iter().map(Vec::as_slice).collect();
    match all.as_slice() {
        [b"hello"] => Ok(PROTOCOL.to_string()),
        [b"makeFolder", path, parent, mode] => disk.make_folder(path, parent, bits(mode)?),
        [b"createFile", path, parent, mode, content] => disk.create(path, parent, bits(mode)?, |file| file.write_all(content).map_err(from_io)),
        [b"copyFile", from, from_parent, id, to, to_parent, mode, value] => disk.copy(from, from_parent, id, to, to_parent, bits(mode)?, value),
        [b"makeLink", target, path, parent] => disk.make_link(target, path, parent),
        [b"move", from, from_parent, id, to, to_parent] => disk.move_entry(from, from_parent, id, to, to_parent).map(nothing),
        [b"exchange", from, from_parent, id, to, to_parent, replaced, mode, value] => disk.exchange(from, from_parent, id, to, to_parent, replaced, bits(mode)?, value).map(nothing),
        [b"removeFile", path, parent, id, mode, value] => disk.remove_file(path, parent, id, bits(mode)?, value).map(nothing),
        [b"removeFolder", path, parent, id] => disk.remove_folder(path, parent, id).map(nothing),
        [b"setMode", path, parent, id, mode] => disk.set_mode(path, parent, id, bits(mode)?).map(nothing),
        [b"flushFolder", path, parent, id] => disk.flush_folder(path, parent, id).map(nothing),
        _ => Err(failure("EINVAL")),
    }
}

fn main() {
    // The rights are those of the request, and not what is left of them by the mask the local agent was started with.
    unsafe { libc::umask(0) };
    let disk = Disk::new();
    let (mut input, mut output) = (io::stdin().lock(), io::stdout().lock());
    // What is no message, or nobody reads any more, ends it.
    while let Ok(Some(fields)) = read_message(&mut input) {
        let told = match answer(&disk, &fields) {
            Ok(value) => write_message(&mut output, &["ok", &value]),
            Err(Failure { code, left }) => write_message(&mut output, &["error", &code, left.as_deref().unwrap_or("")]),
        };
        if told.is_err() {
            return;
        }
    }
}

/// The instants no other program can be made to hit from outside. The rest is tested from Node.js, by the way the local agent goes.
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::path::{Path, PathBuf};

    struct Home(PathBuf);
    impl Home {
        fn new(name: &str) -> Home {
            let home = fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("clero-skills-disk-{}-{name}", std::process::id()));
            // The tests say the rights of what they make.
            unsafe { libc::umask(0o022) };
            fs::create_dir(&home).unwrap();
            Home(home)
        }
        fn at(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
        fn folder(&self, name: &str, text: &str) -> PathBuf {
            fs::create_dir(self.at(name)).unwrap();
            fs::write(self.at(name).join("x"), text).unwrap();
            self.at(name)
        }
        fn text(&self, name: &str) -> Option<String> {
            fs::read_to_string(self.at(name)).ok()
        }
    }
    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn bytes(path: &Path) -> Vec<u8> {
        path.to_str().unwrap().as_bytes().to_vec()
    }
    fn id(path: &Path) -> Vec<u8> {
        let stats = fs::symlink_metadata(path).unwrap();
        let kind = if stats.is_dir() { "folder" } else { "file" };
        format!("{kind}:{}:{}", stats.dev(), stats.ino()).into_bytes()
    }
    fn sha(text: &str) -> String {
        Sha256::digest(text).iter().map(|byte| format!("{byte:02x}")).collect()
    }
    fn disk(meanwhile: impl Fn() + 'static) -> Disk {
        Disk { broken: None, meanwhile: Some(Box::new(meanwhile)) }
    }

    #[test]
    fn another_folder_that_comes_in_the_last_instant_is_back_where_it_was() {
        let home = Home::new("back");
        let (from, theirs, aside) = (home.folder("from", "mine"), home.folder("theirs", "theirs"), home.at("aside"));
        let (mine, their) = (id(&from), id(&theirs));
        let exchange = (from.clone(), theirs.clone(), aside.clone());
        let failure = disk(move || {
            fs::rename(&exchange.0, &exchange.2).unwrap();
            fs::rename(&exchange.1, &exchange.0).unwrap();
        })
        .move_entry(&bytes(&from), &id(&home.0), &mine, &bytes(&home.at("to")), &id(&home.0))
        .unwrap_err();
        assert_eq!((failure.code.as_str(), failure.left), ("CHANGED", None));
        assert!(!home.at("to").exists());
        assert_eq!((id(&from), id(&aside)), (their, mine));
        assert_eq!(home.text("from/x").as_deref(), Some("theirs"));
    }

    #[test]
    fn what_comes_to_the_destination_in_the_last_instant_stays() {
        let home = Home::new("free");
        let from = home.folder("from", "mine");
        for what in ["file", "empty folder"] {
            let to = home.at("to");
            let place = to.clone();
            let act = move || if what == "file" { fs::write(&place, "theirs").unwrap() } else { fs::create_dir(&place).unwrap() };
            let failure = disk(act).move_entry(&bytes(&from), &id(&home.0), &id(&from), &bytes(&to), &id(&home.0)).unwrap_err();
            assert_eq!(failure.code, "EEXIST", "{what}");
            assert_eq!(home.text("from/x").as_deref(), Some("mine"));
            if what == "file" {
                assert_eq!(home.text("to").as_deref(), Some("theirs"));
                fs::remove_file(&to).unwrap();
            }
        }
    }

    #[test]
    fn a_record_that_is_another_one_in_the_last_instant_is_not_replaced() {
        let home = Home::new("record");
        for (name, text) in [("next", "new"), ("record", "old"), ("theirs", "theirs")] {
            fs::write(home.at(name), text).unwrap();
        }
        let (next, record, theirs) = (home.at("next"), home.at("record"), home.at("theirs"));
        let (new, old) = (id(&next), id(&record));
        let to = record.clone();
        let failure = disk(move || fs::rename(&theirs, &to).unwrap()).exchange(&bytes(&next), &id(&home.0), &new, &bytes(&record), &id(&home.0), &old, 0o644, sha("old").as_bytes()).unwrap_err();
        assert_eq!((failure.code.as_str(), failure.left), ("CHANGED", None));
        assert_eq!((home.text("record").as_deref(), home.text("next").as_deref()), (Some("theirs"), Some("new")));
    }

    #[test]
    fn a_record_that_is_written_into_in_the_last_instant_is_not_replaced() {
        let home = Home::new("inside");
        for what in ["content", "rights"] {
            for (name, text) in [("next", "new"), ("record", "old")] {
                fs::write(home.at(name), text).unwrap();
            }
            let (next, record) = (home.at("next"), home.at("record"));
            let (new, old, to) = (id(&next), id(&record), record.clone());
            let act = move || if what == "content" { fs::write(&to, "theirs").unwrap() } else { fs::set_permissions(&to, fs::Permissions::from_mode(0o600)).unwrap() };
            let failure = disk(act).exchange(&bytes(&next), &id(&home.0), &new, &bytes(&record), &id(&home.0), &old, 0o644, sha("old").as_bytes()).unwrap_err();
            assert_eq!((failure.code.as_str(), failure.left), ("CHANGED", None), "{what}");
            assert_eq!((home.text("record").as_deref(), home.text("next").as_deref()), (Some(if what == "content" { "theirs" } else { "old" }), Some("new")));
            assert_eq!(id(&record), old);
            fs::remove_file(&next).unwrap();
            fs::remove_file(&record).unwrap();
        }
    }

    #[test]
    fn what_took_place_and_could_not_be_flushed_is_told_as_both() {
        let home = Home::new("flush");
        let mut broken = disk(|| {});
        broken.broken = Some("EIO");
        let from = home.folder("from", "mine");
        let mine = id(&from);
        let failure = broken.move_entry(&bytes(&from), &id(&home.0), &mine, &bytes(&home.at("to")), &id(&home.0)).unwrap_err();
        assert_eq!((failure.code.as_str(), failure.left.unwrap().into_bytes()), ("EIO", mine));
        assert!(home.at("to/x").exists() && !from.exists());
        for (name, text) in [("next", "new"), ("record", "old")] {
            fs::write(home.at(name), text).unwrap();
        }
        let (next, record) = (home.at("next"), home.at("record"));
        let new = id(&next);
        let failure = broken.exchange(&bytes(&next), &id(&home.0), &new, &bytes(&record), &id(&home.0), &id(&record), 0o644, sha("old").as_bytes()).unwrap_err();
        assert_eq!((failure.code.as_str(), failure.left.unwrap().into_bytes()), ("EIO", new));
        assert_eq!(home.text("record").as_deref(), Some("new"));
        assert!(broken.flush_folder(&bytes(&home.at("to")), &id(&home.0), &id(&home.at("to"))).is_err());
        // Of a file that was made only the name is left.
        let failure = broken.create(&bytes(&home.at("file")), &id(&home.0), 0o600, |file| file.write_all(b"x").map_err(from_io)).unwrap_err();
        assert_eq!((failure.left.unwrap().into_bytes(), home.text("file").as_deref()), (id(&home.at("file")), Some("")));
    }

    #[test]
    fn only_a_folder_may_be_one_the_disk_cannot_flush() {
        let code = |is_folder, thorough: Option<&str>, plain: Option<&str>| {
            flushed(is_folder, || thorough.map(|code| if code.is_empty() { Ok(()) } else { Err(failure(code)) }), || plain.map_or(Ok(()), |code| Err(failure(code)))).map_err(|error| error.code)
        };
        assert_eq!(code(true, None, Some("EINVAL")), Ok(()));
        assert_eq!(code(false, None, Some("EINVAL")), Err("EINVAL".into()));
        assert_eq!(code(false, Some("ENOTSUP"), None), Ok(()));
        assert_eq!(code(false, Some(""), Some("EIO")), Ok(()));
        // The plain way after a failure of the thorough one would say that all is well.
        for is_folder in [true, false] {
            assert_eq!(code(is_folder, Some("EIO"), None), Err("EIO".into()));
            assert_eq!(code(is_folder, Some("ENOTSUP"), Some("EIO")), Err("EIO".into()));
        }
    }
}
