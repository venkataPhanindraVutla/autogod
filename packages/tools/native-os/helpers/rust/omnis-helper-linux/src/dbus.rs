//! The real D-Bus backends: logind, UPower, Notifications (zbus, blocking) and the Secret Service
//! (the `secret-service` crate). Every call opens its own short-lived connection; the helper is
//! a request/response process and none of these paths is hot.

use std::collections::HashMap;

use secret_service::blocking::SecretService;
use secret_service::EncryptionType;
use zbus::blocking::{Connection, Proxy};
use zbus::proxy::CacheProperties;
use zbus::zvariant::Value;

use crate::host::{BatteryReading, SecretError, SecretStore, SessionBus, SystemBus};

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

fn proxy<'a>(
    connection: &'a Connection,
    destination: &'a str,
    path: &'a str,
    interface: &'a str,
) -> Result<Proxy<'a>, String> {
    zbus::blocking::proxy::Builder::new(connection)
        .destination(destination)
        .map_err(text)?
        .path(path)
        .map_err(text)?
        .interface(interface)
        .map_err(text)?
        .cache_properties(CacheProperties::No)
        .build()
        .map_err(text)
}

pub struct ZbusSystem;

const LOGIN: &str = "org.freedesktop.login1";
const LOGIN_PATH: &str = "/org/freedesktop/login1";
const UPOWER: &str = "org.freedesktop.UPower";

impl SystemBus for ZbusSystem {
    fn set_backlight(&self, device: &str, value: u32) -> Result<(), String> {
        let connection = Connection::system().map_err(text)?;
        let session =
            proxy(&connection, LOGIN, "/org/freedesktop/login1/session/auto", "org.freedesktop.login1.Session")?;
        session.call_method("SetBrightness", &("backlight", device, value)).map(|_| ()).map_err(text)
    }

    fn power_can(&self, action: &str) -> Result<String, String> {
        let connection = Connection::system().map_err(text)?;
        let manager = proxy(&connection, LOGIN, LOGIN_PATH, "org.freedesktop.login1.Manager")?;
        let method = format!("Can{action}");
        manager.call(method.as_str(), &()).map_err(text)
    }

    fn power_do(&self, action: &str) -> Result<(), String> {
        let connection = Connection::system().map_err(text)?;
        let manager = proxy(&connection, LOGIN, LOGIN_PATH, "org.freedesktop.login1.Manager")?;
        manager.call_method(action, &(false,)).map(|_| ()).map_err(text)
    }

    fn battery(&self) -> Result<Option<BatteryReading>, String> {
        let connection = Connection::system().map_err(text)?;
        let device = proxy(
            &connection,
            UPOWER,
            "/org/freedesktop/UPower/devices/DisplayDevice",
            "org.freedesktop.UPower.Device",
        )?;
        let present: bool = device.get_property("IsPresent").map_err(text)?;
        if !present {
            return Ok(None);
        }
        let root = proxy(&connection, UPOWER, "/org/freedesktop/UPower", "org.freedesktop.UPower")?;
        let on_battery: bool = root.get_property("OnBattery").map_err(text)?;
        let capacity: Option<f64> = device.get_property::<f64>("Capacity").ok().filter(|value| *value > 0.0);
        Ok(Some(BatteryReading {
            percent: device.get_property("Percentage").map_err(text)?,
            state: device.get_property("State").map_err(text)?,
            on_battery,
            seconds_to_empty: device.get_property("TimeToEmpty").map_err(text)?,
            seconds_to_full: device.get_property("TimeToFull").map_err(text)?,
            capacity_percent: capacity,
        }))
    }
}

pub struct ZbusSession;

impl SessionBus for ZbusSession {
    fn notify(&self, summary: &str, body: &str) -> Result<u32, String> {
        let connection = Connection::session().map_err(text)?;
        let notifications = proxy(
            &connection,
            "org.freedesktop.Notifications",
            "/org/freedesktop/Notifications",
            "org.freedesktop.Notifications",
        )?;
        let hints: HashMap<&str, Value> = HashMap::new();
        notifications
            .call("Notify", &("Omnis", 0u32, "", summary, body, Vec::<&str>::new(), hints, -1i32))
            .map_err(text)
    }
}

pub struct SecretServiceStore;

fn attributes<'a>(service: &'a str, account: &'a str) -> HashMap<&'a str, &'a str> {
    HashMap::from([("service", service), ("account", account), ("application", "omnis")])
}

fn map_error(error: secret_service::Error) -> SecretError {
    match error {
        secret_service::Error::Locked => SecretError::Locked,
        secret_service::Error::NoResult => SecretError::Failed("the item was not found".to_string()),
        secret_service::Error::Unavailable => SecretError::Unavailable("no Secret Service is running".to_string()),
        secret_service::Error::Prompt => SecretError::Locked,
        other => SecretError::Failed(other.to_string()),
    }
}

impl SecretServiceStore {
    fn connect() -> Result<SecretService<'static>, SecretError> {
        SecretService::connect(EncryptionType::Dh).map_err(|error| match map_error(error) {
            SecretError::Failed(why) => SecretError::Unavailable(why),
            other => other,
        })
    }

    /// Finds the item's secret, unlocking it when the default collection allows that without a prompt.
    fn find(service: &str, account: &str) -> Result<Option<Vec<u8>>, SecretError> {
        let connection = Self::connect()?;
        let found = connection.search_items(attributes(service, account)).map_err(map_error)?;
        let item = match found.unlocked.into_iter().next() {
            Some(item) => item,
            None => match found.locked.into_iter().next() {
                Some(item) => {
                    item.unlock().map_err(map_error)?;
                    item
                }
                None => return Ok(None),
            },
        };
        let secret = item.get_secret().map_err(map_error)?;
        Ok(Some(secret))
    }
}

impl SecretStore for SecretServiceStore {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, SecretError> {
        Self::find(service, account)
    }

    fn exists(&self, service: &str, account: &str) -> Result<bool, SecretError> {
        let connection = Self::connect()?;
        let found = connection.search_items(attributes(service, account)).map_err(map_error)?;
        Ok(!found.unlocked.is_empty() || !found.locked.is_empty())
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), SecretError> {
        let connection = Self::connect()?;
        let collection = connection.get_default_collection().map_err(map_error)?;
        collection.unlock().map_err(map_error)?;
        collection
            .create_item(&format!("{service}/{account}"), attributes(service, account), secret, true, "text/plain")
            .map(|_| ())
            .map_err(map_error)
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, SecretError> {
        let connection = Self::connect()?;
        let found = connection.search_items(attributes(service, account)).map_err(map_error)?;
        let mut removed = false;
        for item in found.unlocked.into_iter().chain(found.locked) {
            item.unlock().map_err(map_error)?;
            item.delete().map_err(map_error)?;
            removed = true;
        }
        Ok(removed)
    }
}
