//! The privacy consent store: `CapabilityAccessManager\ConsentStore\<capability>`, value `Value`
//! (`Allow` or `Deny`). Settings > Privacy > Microphone writes it; the user hive holds the per-user
//! switch and the machine hive the device-wide one.

use windows::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};

use super::{from_wide, pcwstr, wide};
use crate::host::{Hive, PrivacyApi};

pub struct ConsentStore;

impl PrivacyApi for ConsentStore {
    fn consent(&self, hive: Hive, capability: &str) -> Option<String> {
        let root: HKEY = if hive == Hive::CurrentUser { HKEY_CURRENT_USER } else { HKEY_LOCAL_MACHINE };
        let path = wide(&format!(
            "Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\{capability}"
        ));
        let value = wide("Value");
        let mut buffer = [0u16; 64];
        let mut size = std::mem::size_of_val(&buffer) as u32;
        // SAFETY: the key path and value name are zero-terminated; `buffer` and `size` describe the output buffer.
        let read = unsafe {
            RegGetValueW(
                root,
                pcwstr(&path),
                pcwstr(&value),
                RRF_RT_REG_SZ,
                None,
                Some(buffer.as_mut_ptr().cast()),
                Some(&mut size),
            )
        };
        read.is_ok().then(|| from_wide(&buffer))
    }
}
