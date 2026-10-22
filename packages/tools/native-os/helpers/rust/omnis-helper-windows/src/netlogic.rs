//! Pure helpers for the Wi-Fi, Bluetooth and storage backends: the temporary WLAN profile, the
//! mappings from Native Wifi values to the wire vocabulary, address formatting. No OS calls, so the
//! secret-handling rule (the key lives only in an in-memory profile) is tested on every host.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Auth {
    Open,
    Wpa2Psk,
    WpaPsk,
    Wpa3Sae,
}

impl Auth {
    /// From the wire vocabulary of `security_label`. WEP is not offered: Windows 11 refuses to join it.
    pub fn from_label(label: &str) -> Option<Auth> {
        match label {
            "open" => Some(Auth::Open),
            "wpa" => Some(Auth::WpaPsk),
            "wpa2" => Some(Auth::Wpa2Psk),
            "wpa3" => Some(Auth::Wpa3Sae),
            _ => None,
        }
    }
}

/// `DOT11_AUTH_ALGORITHM` and `DOT11_CIPHER_ALGORITHM` to the wire security names.
pub fn security_label(auth: u32, cipher: u32) -> &'static str {
    const WEP_CIPHERS: [u32; 3] = [0x01, 0x05, 0x101]; // WEP40, WEP104, WEP (RSN-less)
    match auth {
        1 if WEP_CIPHERS.contains(&cipher) => "wep",
        1 => "open",
        2 => "wep",
        3 | 4 => "wpa",
        6 | 7 => "wpa2",
        8 | 9 | 11 => "wpa3",
        _ => "unknown",
    }
}

/// Native Wifi reports signal quality 0 to 100, defined as linear from -100 dBm to -50 dBm.
pub fn rssi_from_quality(quality: u32) -> i64 {
    i64::from(quality.min(100)) / 2 - 100
}

pub fn mac_text(address: u64) -> String {
    let bytes = address.to_be_bytes();
    bytes[2..].iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

pub fn prefix_to_mask(prefix: u32) -> Option<String> {
    if prefix > 32 {
        return None;
    }
    let mask: u32 = if prefix == 0 { 0 } else { u32::MAX << (32 - prefix) };
    Some(format!("{}.{}.{}.{}", mask >> 24, (mask >> 16) & 255, (mask >> 8) & 255, mask & 255))
}

pub fn xml_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

/// XML 1.0 cannot carry control characters, so a name or key with one cannot become a profile.
pub fn profile_safe(text: &str) -> bool {
    !text.chars().any(|c| c.is_control())
}

/// The temporary profile handed to `WlanConnect` (`wlan_connection_mode_temporary_profile`). The
/// pass phrase is inside this string only; the string is passed to the API and dropped. Nothing is
/// written to disk and Windows stores no profile for a temporary connection.
pub fn wifi_profile_xml(ssid: &str, key: &str, auth: Auth) -> String {
    let name = xml_escape(ssid);
    let (authentication, encryption) = match auth {
        Auth::Open => ("open", "none"),
        Auth::WpaPsk => ("WPAPSK", "TKIP"),
        Auth::Wpa2Psk => ("WPA2PSK", "AES"),
        Auth::Wpa3Sae => ("WPA3SAE", "AES"),
    };
    let shared = if auth == Auth::Open {
        String::new()
    } else {
        format!(
            "<sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>{}</keyMaterial></sharedKey>",
            xml_escape(key)
        )
    };
    format!(
        "<?xml version=\"1.0\"?><WLANProfile xmlns=\"http://www.microsoft.com/networking/WLAN/profile/v1\">\
<name>{name}</name><SSIDConfig><SSID><name>{name}</name></SSID></SSIDConfig>\
<connectionType>ESS</connectionType><connectionMode>manual</connectionMode>\
<MSM><security><authEncryption><authentication>{authentication}</authentication>\
<encryption>{encryption}</encryption><useOneX>false</useOneX></authEncryption>{shared}</security></MSM></WLANProfile>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn security_names_follow_the_authentication_algorithm() {
        assert_eq!(security_label(1, 0), "open");
        assert_eq!(security_label(1, 0x01), "wep");
        assert_eq!(security_label(2, 0x01), "wep");
        assert_eq!(security_label(4, 4), "wpa");
        assert_eq!(security_label(7, 4), "wpa2");
        assert_eq!(security_label(9, 4), "wpa3");
        assert_eq!(security_label(10, 4), "unknown");
        assert_eq!(Auth::from_label("wep"), None);
        assert_eq!(Auth::from_label("wpa3"), Some(Auth::Wpa3Sae));
    }

    #[test]
    fn signal_quality_maps_onto_dbm() {
        assert_eq!(rssi_from_quality(0), -100);
        assert_eq!(rssi_from_quality(100), -50);
        assert_eq!(rssi_from_quality(60), -70);
        assert_eq!(rssi_from_quality(250), -50);
    }

    #[test]
    fn addresses_and_masks_are_formatted() {
        assert_eq!(mac_text(0x0000_AABB_CC01_0203), "AA:BB:CC:01:02:03");
        assert_eq!(prefix_to_mask(24).as_deref(), Some("255.255.255.0"));
        assert_eq!(prefix_to_mask(0).as_deref(), Some("0.0.0.0"));
        assert_eq!(prefix_to_mask(33), None);
    }

    #[test]
    fn the_profile_escapes_xml_and_keeps_the_key_inside_the_shared_key_element_only() {
        let xml = wifi_profile_xml("Cafe <\"A&B\">", "p&ss<w>rd", Auth::Wpa2Psk);
        assert!(xml.contains("<name>Cafe &lt;&quot;A&amp;B&quot;&gt;</name>"));
        assert!(xml.contains("<keyMaterial>p&amp;ss&lt;w&gt;rd</keyMaterial>"));
        assert!(xml.contains("<authentication>WPA2PSK</authentication><encryption>AES</encryption>"));
        assert_eq!(xml.matches("p&amp;ss").count(), 1);
        assert!(!wifi_profile_xml("x", "k", Auth::Wpa3Sae).contains("WPA2PSK"));
        let open = wifi_profile_xml("Guest", "ignored-key", Auth::Open);
        assert!(!open.contains("ignored-key") && !open.contains("sharedKey"));
        assert!(open.contains("<authentication>open</authentication><encryption>none</encryption>"));
    }

    #[test]
    fn control_characters_cannot_enter_a_profile() {
        assert!(profile_safe("Home Wi-Fi \u{e9}"));
        assert!(!profile_safe("a\u{0}b"));
        assert!(!profile_safe("line\nbreak"));
    }
}
