//! HKEY_CURRENT_USER default values for the two native-messaging host keys. The group module has
//! already restricted the key and value; this only does the registry calls.

use windows::core::PCWSTR;
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegGetValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
    REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
};

use super::{from_wide, pcwstr, wide};
use crate::registry::RegistryApi;

pub struct UserRegistry;

impl RegistryApi for UserRegistry {
    fn read_default(&self, key: &str) -> Result<Option<String>, String> {
        let path = wide(key);
        let mut buffer = [0u16; 1024];
        let mut size = std::mem::size_of_val(&buffer) as u32;
        // SAFETY: the key path is zero-terminated; `buffer` and `size` describe the output buffer.
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                pcwstr(&path),
                PCWSTR::null(),
                RRF_RT_REG_SZ,
                None,
                Some(buffer.as_mut_ptr().cast()),
                Some(&mut size),
            )
        };
        if status == ERROR_SUCCESS {
            Ok(Some(from_wide(&buffer)))
        } else if status == ERROR_FILE_NOT_FOUND {
            // The key or its default value is not there.
            Ok(None)
        } else {
            Err("read".to_string())
        }
    }

    fn write_default(&self, key: &str, value: &str) -> Result<(), String> {
        let path = wide(key);
        let data = wide(value);
        let mut handle = HKEY::default();
        // SAFETY: the path is zero-terminated and the key handle is closed below. The byte slice is the
        // UTF-16 text with its terminator, as REG_SZ requires.
        unsafe {
            let created = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                pcwstr(&path),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut handle,
                None,
            );
            if created != ERROR_SUCCESS {
                return Err("create".to_string());
            }
            let bytes = std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), data.len() * 2);
            let set = RegSetValueExW(handle, PCWSTR::null(), None, REG_SZ, Some(bytes));
            let _ = RegCloseKey(handle);
            if set == ERROR_SUCCESS {
                Ok(())
            } else {
                Err("set".to_string())
            }
        }
    }
}
