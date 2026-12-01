use keyring::Entry;
use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
    app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> crate::Result<SecureStorage<R>> {
    Ok(SecureStorage(app.clone()))
}

/// Access to the secure-storage APIs.
pub struct SecureStorage<R: Runtime>(AppHandle<R>);

impl<R: Runtime> SecureStorage<R> {
    
    pub fn get_item(&self, app: AppHandle<R>, payload: OptionsRequest) -> crate::Result<GetItemResponse> {
        let key = payload.prefixed_key;

        if key.is_none() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "Key not found").into());
        }

        let entry = Entry::new(&*app.config().product_name.clone().unwrap(), &*key.unwrap())
            .map_err(|_| std::io::Error::other("Could not open secure storage"))?;
        match entry.get_password() {
            Ok(data) => Ok(GetItemResponse { data: Some(data) }),
            Err(keyring::Error::NoEntry) => Ok(GetItemResponse { data: None }),
            Err(_) => Err(std::io::Error::other("Could not read secure storage").into()),
        }
    }

    pub fn set_item(&self, app: AppHandle<R>, payload: OptionsRequest) -> crate::Result<Option<String>> {
        let key = payload.prefixed_key;

        if key.is_none() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "Key not found").into());
        }

        if payload.data.is_none() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "Data not found").into());
        }

        let entry = Entry::new(&*app.config().product_name.clone().unwrap(), &*key.unwrap())
            .map_err(|_| std::io::Error::other("Could not open secure storage"))?;

        let payload_data = payload.data.clone().unwrap();

        let result = entry.set_password(&*payload.data.unwrap());

        match result {
            Ok(_) => {
                Ok(Some(payload_data))
            }
            Err(_) => {
                Err(std::io::Error::new(std::io::ErrorKind::NotFound, "Data not found").into())
            }
        }
    }

    pub fn remove_item(&self, app: AppHandle<R>, payload: OptionsRequest) -> crate::Result<bool> {
        let key = payload.prefixed_key;

        if key.is_none() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "Key not found").into());
        }

        let entry = Entry::new(&*app.config().product_name.clone().unwrap(), &*key.unwrap())
            .map_err(|_| std::io::Error::other("Could not open secure storage"))?;

        let result = entry.delete_credential();

        match result {
            Ok(_) => {
                Ok(true)
            }
            Err(keyring::Error::NoEntry) => Ok(false),
            Err(_) => {
                Err(std::io::Error::new(std::io::ErrorKind::NotFound, "Key not found").into())
            }
        }
    }
}
