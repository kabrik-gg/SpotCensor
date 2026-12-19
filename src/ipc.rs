use std::{fs, path::Path};

use anyhow::{bail, Context, Result};
use windows_sys::Win32::Security::Cryptography::{
    BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
};

use crate::config::{write_bytes_atomic, AppPaths};

const MARKER: &str = "__SPOTCENSOR_INSTALL_KEY__";
const EXTENSIONS: [&str; 2] = ["spotcensor.js", "spotcensor-wave.js"];

pub fn random_key() -> Result<String> {
    use std::fmt::Write as _;
    let mut bytes = [0u8; 32];
    // SAFETY: the OS RNG writes into the supplied buffer for the specified length.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        bail!("Windows random generator failed");
    }
    let mut key = String::with_capacity(64);
    for byte in bytes {
        write!(key, "{byte:02x}")?;
    }
    Ok(key)
}

pub fn matches_key(expected: &str, provided: &str) -> bool {
    expected.len() == 64
        && provided.len() == 64
        && expected
            .bytes()
            .zip(provided.bytes())
            .fold(0, |diff, (a, b)| diff | (a ^ b))
            == 0
}

pub fn installation_key(paths: &AppPaths) -> Result<Option<String>> {
    match read_installation_key(paths)? {
        KeyState::Valid(key) => Ok(Some(key)),
        KeyState::Missing => Ok(None),
        KeyState::InvalidContent => bail!("Invalid SpotCensor installation key"),
    }
}

enum KeyState {
    Valid(String),
    Missing,
    InvalidContent,
}

fn read_installation_key(paths: &AppPaths) -> Result<KeyState> {
    let path = paths.settings_path.with_file_name("ipc-key");
    use std::io::Read;
    let read = (|| {
        let mut key = String::new();
        crate::config::open_regular_file(&path)?
            .take(65)
            .read_to_string(&mut key)?;
        Ok::<_, std::io::Error>(key)
    })();
    match read {
        Ok(key) if key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()) => {
            Ok(KeyState::Valid(key))
        }
        Ok(_) => Ok(KeyState::InvalidContent),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(KeyState::Missing),
        Err(e) => Err(e.into()),
    }
}

pub fn provision_extensions(paths: &AppPaths, source: &Path, destination: &Path) -> Result<()> {
    let templates = EXTENSIONS.map(|name| fs::read_to_string(source.join(name)));
    let [core, wave] = templates;
    let templates = [core?, wave?];
    if templates
        .iter()
        .any(|text| text.matches(MARKER).count() != 1)
    {
        bail!("SpotCensor extension templates are missing their installation key placeholder");
    }

    crate::config::ensure_real_directory(destination)?;

    let key = match read_installation_key(paths)? {
        KeyState::Valid(key) => key,
        KeyState::Missing | KeyState::InvalidContent => {
            let key = random_key()?;
            let path = paths.settings_path.with_file_name("ipc-key");
            write_bytes_atomic(&paths.staging_dir, &path, key.as_bytes())?;
            key
        }
    };
    for (name, template) in EXTENSIONS.into_iter().zip(templates) {
        let path = destination.join(name);
        let script = template.replace(MARKER, &key);
        write_bytes_atomic(destination, &path, script.as_bytes())?;
    }
    Ok(())
}

pub fn provision_current_installation(paths: &AppPaths) -> Result<()> {
    let exe = std::env::current_exe()?;
    let dir = exe.parent().context("Missing application directory")?;
    let roaming = std::env::var_os("APPDATA").context("APPDATA is unavailable")?;
    let roaming_path = std::path::PathBuf::from(roaming);
    let destination = roaming_path.join("spicetify").join("Extensions");
    crate::config::ensure_real_directory_under(&roaming_path, &destination)?;
    provision_extensions(paths, &dir.join("extension"), &destination)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provisioned_templates_share_installation_key_without_modifying_sources() {
        let root = std::env::temp_dir().join(format!("spotcensor-ipc-{}", random_key().unwrap()));
        let paths = AppPaths::from_base_dir(root.join("data")).unwrap();
        let source = root.join("templates");
        let target = root.join("extensions");
        fs::create_dir(&source).unwrap();
        for name in EXTENSIONS {
            fs::write(source.join(name), MARKER).unwrap();
        }
        provision_extensions(&paths, &source, &target).unwrap();
        let key = installation_key(&paths).unwrap().unwrap();
        assert_eq!(key.len(), 64);
        assert!(matches_key(&key, &key));
        assert!(!matches_key(&key, &random_key().unwrap()));
        assert!(!matches_key(&key, "1"));
        // Corrupt regular ipc-key file should be regenerated on provision.
        fs::write(paths.settings_path.with_file_name("ipc-key"), b"bad\r\n").unwrap();
        provision_extensions(&paths, &source, &target).unwrap();
        let regenerated = installation_key(&paths).unwrap().unwrap();
        assert_eq!(regenerated.len(), 64);
        assert_ne!(regenerated, key);
        for name in EXTENSIONS {
            assert_eq!(fs::read_to_string(target.join(name)).unwrap(), regenerated);
            assert_eq!(fs::read_to_string(source.join(name)).unwrap(), MARKER);
        }
        fs::remove_dir_all(root).unwrap();
    }
}
