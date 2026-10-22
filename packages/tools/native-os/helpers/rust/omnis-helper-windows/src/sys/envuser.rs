//! The user environment: `HKEY_CURRENT_USER\Environment`. Text values only (`REG_SZ`,
//! `REG_EXPAND_SZ`); the value is stored as UTF-16 with its terminating zero, as Windows expects.
//! After a change `WM_SETTINGCHANGE` ("Environment") is broadcast so Explorer and new processes pick
//! it up. The machine hive is never opened.

use windows::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS, LPARAM, WPARAM,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegDeleteValueW, RegEnumValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
    HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
};

use super::{from_wide, pcwstr, wide};
use crate::envuser::{Entry, EnvError, Kind, UserEnvBackend};

pub struct UserEnvironment;

/// Closes the key when dropped.
struct Key(HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        // SAFETY: the key was opened by RegOpenKeyExW and is closed once.
        unsafe {
            let _ = RegCloseKey(self.0);
        }
    }
}

const SUBKEY: &str = "Environment";

fn open(access: windows::Win32::System::Registry::REG_SAM_FLAGS) -> Result<Key, EnvError> {
    let subkey = wide(SUBKEY);
    let mut key = HKEY::default();
    // SAFETY: `subkey` is zero-terminated and `key` receives the handle that `Key` closes.
    let status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, pcwstr(&subkey), Some(0), access, &mut key) };
    if status == ERROR_SUCCESS {
        Ok(Key(key))
    } else if status == ERROR_ACCESS_DENIED {
        Err(EnvError::Denied("the user environment could not be opened".to_string()))
    } else {
        Err(EnvError::Failed("the user environment could not be opened".to_string()))
    }
}

fn text_of(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
    from_wide(&units)
}

impl UserEnvBackend for UserEnvironment {
    fn names(&self) -> Result<Vec<String>, EnvError> {
        let key = open(KEY_READ)?;
        let mut names = Vec::new();
        for index in 0u32.. {
            let mut buffer = [0u16; 260];
            let mut length = buffer.len() as u32;
            // SAFETY: `buffer` and `length` describe the name buffer; no data is requested.
            let status = unsafe {
                RegEnumValueW(
                    key.0,
                    index,
                    Some(windows::core::PWSTR(buffer.as_mut_ptr())),
                    &mut length,
                    None,
                    None,
                    None,
                    None,
                )
            };
            if status == ERROR_NO_MORE_ITEMS {
                break;
            }
            if status == ERROR_SUCCESS {
                names.push(from_wide(&buffer));
            } else if status != ERROR_MORE_DATA {
                return Err(EnvError::Failed("the user environment could not be listed".to_string()));
            }
        }
        Ok(names)
    }

    fn read(&self, name: &str) -> Result<Option<Entry>, EnvError> {
        let key = open(KEY_READ)?;
        let value = wide(name);
        let mut kind = REG_VALUE_TYPE::default();
        let mut size = 0u32;
        // SAFETY: the first call only asks for the type and the size.
        let status = unsafe { RegQueryValueExW(key.0, pcwstr(&value), None, Some(&mut kind), None, Some(&mut size)) };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS && status != ERROR_MORE_DATA {
            return Err(EnvError::Failed("the variable could not be read".to_string()));
        }
        if kind != REG_SZ && kind != REG_EXPAND_SZ {
            return Ok(Some(Entry { kind: Kind::Other, value: None }));
        }
        let mut data = vec![0u8; size as usize + 2];
        let mut capacity = data.len() as u32;
        // SAFETY: `data` has `capacity` bytes.
        let status = unsafe {
            RegQueryValueExW(key.0, pcwstr(&value), None, Some(&mut kind), Some(data.as_mut_ptr()), Some(&mut capacity))
        };
        if status != ERROR_SUCCESS {
            return Err(EnvError::Failed("the variable could not be read".to_string()));
        }
        data.truncate(capacity as usize);
        Ok(Some(Entry {
            kind: if kind == REG_EXPAND_SZ { Kind::Expandable } else { Kind::Text },
            value: Some(text_of(&data)),
        }))
    }

    fn write(&self, name: &str, value: &str, kind: Kind) -> Result<(), EnvError> {
        let key = open(KEY_SET_VALUE)?;
        let label = wide(name);
        let text = wide(value);
        let bytes: Vec<u8> = text.iter().flat_map(|unit| unit.to_le_bytes()).collect();
        let registry_kind = if kind == Kind::Expandable { REG_EXPAND_SZ } else { REG_SZ };
        // SAFETY: `label` is zero-terminated and `bytes` holds the zero-terminated UTF-16 value.
        let status = unsafe { RegSetValueExW(key.0, pcwstr(&label), Some(0), registry_kind, Some(&bytes)) };
        if status == ERROR_SUCCESS {
            Ok(())
        } else if status == ERROR_ACCESS_DENIED {
            Err(EnvError::Denied("the registry refused the write".to_string()))
        } else {
            Err(EnvError::Failed("the variable could not be written".to_string()))
        }
    }

    fn delete(&self, name: &str) -> Result<bool, EnvError> {
        let key = open(KEY_SET_VALUE)?;
        let label = wide(name);
        // SAFETY: `label` is zero-terminated.
        let status = unsafe { RegDeleteValueW(key.0, pcwstr(&label)) };
        if status == ERROR_SUCCESS {
            Ok(true)
        } else if status == ERROR_FILE_NOT_FOUND {
            Ok(false)
        } else if status == ERROR_ACCESS_DENIED {
            Err(EnvError::Denied("the registry refused the change".to_string()))
        } else {
            Err(EnvError::Failed("the variable could not be removed".to_string()))
        }
    }

    fn broadcast(&self) {
        let setting = wide(SUBKEY);
        let mut result = 0usize;
        // SAFETY: `setting` is zero-terminated and outlives the call; the broadcast gives up after two seconds per window.
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                WPARAM(0),
                LPARAM(setting.as_ptr() as isize),
                SMTO_ABORTIFHUNG,
                2000,
                Some(&mut result),
            );
        }
    }
}
