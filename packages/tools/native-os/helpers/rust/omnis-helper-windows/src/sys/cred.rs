//! Windows Credential Manager: generic credentials under the target `<service>:<account>`. The
//! secret is the credential blob (UTF-8 bytes) and never leaves these calls except in the reply of
//! `keychain.get`. A blob is limited to `CRED_MAX_CREDENTIAL_BLOB_SIZE` (2560) bytes by Windows.

use windows::core::PWSTR;
use windows::Win32::Foundation::ERROR_NOT_FOUND;
use windows::Win32::Security::Credentials::{
    CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
};

use super::{pcwstr, wide};
use crate::host::{SecretError, SecretStore};

pub const MAX_BLOB: usize = 2560;

pub struct CredentialManager;

fn target(service: &str, account: &str) -> Vec<u16> {
    wide(&format!("{service}:{account}"))
}

fn is_missing(error: &windows::core::Error) -> bool {
    error.code() == ERROR_NOT_FOUND.to_hresult()
}

impl CredentialManager {
    fn read(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, SecretError> {
        let name = target(service, account);
        let mut found: *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: `name` is zero-terminated and outlives the call; `found` receives a buffer we free below.
        let read = unsafe { CredReadW(pcwstr(&name), CRED_TYPE_GENERIC, None, &mut found) };
        match read {
            Err(error) if is_missing(&error) => Ok(None),
            Err(_) => Err(SecretError::Failed("read".to_string())),
            Ok(()) => {
                // SAFETY: a successful read returns a valid CREDENTIALW whose blob is `CredentialBlobSize` bytes.
                let bytes = unsafe {
                    let credential = &*found;
                    let blob = if credential.CredentialBlob.is_null() || credential.CredentialBlobSize == 0 {
                        Vec::new()
                    } else {
                        std::slice::from_raw_parts(credential.CredentialBlob, credential.CredentialBlobSize as usize)
                            .to_vec()
                    };
                    CredFree(found as *const _);
                    blob
                };
                Ok(Some(bytes))
            }
        }
    }
}

impl SecretStore for CredentialManager {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, SecretError> {
        self.read(service, account)
    }

    fn exists(&self, service: &str, account: &str) -> Result<bool, SecretError> {
        self.read(service, account).map(|found| found.is_some())
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), SecretError> {
        if secret.len() > MAX_BLOB {
            return Err(SecretError::Failed("blob too large".to_string()));
        }
        let mut name = target(service, account);
        let mut user = wide(account);
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(name.as_mut_ptr()),
            UserName: PWSTR(user.as_mut_ptr()),
            CredentialBlobSize: secret.len() as u32,
            CredentialBlob: secret.as_ptr() as *mut u8,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        // SAFETY: the pointers in `credential` stay valid for the call; Windows copies the blob.
        unsafe { CredWriteW(&credential, 0) }.map_err(|_| SecretError::Failed("write".to_string()))
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, SecretError> {
        let name = target(service, account);
        // SAFETY: `name` is zero-terminated and outlives the call.
        match unsafe { CredDeleteW(pcwstr(&name), CRED_TYPE_GENERIC, None) } {
            Ok(()) => Ok(true),
            Err(error) if is_missing(&error) => Ok(false),
            Err(_) => Err(SecretError::Failed("delete".to_string())),
        }
    }
}
