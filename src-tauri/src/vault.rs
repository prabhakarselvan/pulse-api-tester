//! The Vault: secrets referenced as `{{vault:name}}`. Values live in the
//! macOS Keychain (service "Pulse Vault"), never in Pulse's database,
//! history or exports; the database keeps only the list of names. Values
//! are cached in memory after the first read so sends don't hit the
//! Keychain every time.

use crate::store::{self, Db};
use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};
use tauri::State;

#[cfg_attr(test, allow(dead_code))]
pub const SERVICE: &str = "Pulse Vault";
const NAMES_KEY: &str = "vault_names";

fn cache() -> &'static RwLock<HashMap<String, String>> {
    static C: OnceLock<RwLock<HashMap<String, String>>> = OnceLock::new();
    C.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

// --- Backends: the macOS Keychain, or memory (tests and other systems). ---

#[cfg(all(target_os = "macos", not(test)))]
mod backend {
    use security_framework::passwords;
    pub fn set(name: &str, value: &str) -> Result<(), String> {
        passwords::set_generic_password(super::SERVICE, name, value.as_bytes()).map_err(|e| format!("The Keychain refused to save it: {e}"))
    }
    pub fn get(name: &str) -> Option<String> {
        passwords::get_generic_password(super::SERVICE, name).ok().and_then(|b| String::from_utf8(b).ok())
    }
    pub fn delete(name: &str) {
        let _ = passwords::delete_generic_password(super::SERVICE, name);
    }
    pub const STORAGE: &str = "macOS Keychain";
}

#[cfg(any(not(target_os = "macos"), test))]
mod backend {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    fn mem() -> &'static Mutex<HashMap<String, String>> {
        static M: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        M.get_or_init(|| Mutex::new(HashMap::new()))
    }
    pub fn set(name: &str, value: &str) -> Result<(), String> {
        mem().lock().map_err(|_| "lock poisoned")?.insert(name.into(), value.into());
        Ok(())
    }
    pub fn get(name: &str) -> Option<String> {
        mem().lock().ok()?.get(name).cloned()
    }
    pub fn delete(name: &str) {
        if let Ok(mut m) = mem().lock() {
            m.remove(name);
        }
    }
    pub const STORAGE: &str = "memory (this session only)";
}

/// The value for `{{vault:name}}` (None when there's no such secret).
pub fn lookup(name: &str) -> Option<String> {
    if !valid_name(name) {
        return None;
    }
    if let Some(v) = cache().read().ok().and_then(|c| c.get(name).cloned()) {
        return Some(v);
    }
    let v = backend::get(name)?;
    if let Ok(mut c) = cache().write() {
        c.insert(name.into(), v.clone());
    }
    Some(v)
}

fn names(conn: &rusqlite::Connection) -> Vec<String> {
    store::get_setting(conn, NAMES_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

fn save_names(conn: &rusqlite::Connection, mut list: Vec<String>) -> Result<(), String> {
    list.sort();
    list.dedup();
    store::set_setting(conn, NAMES_KEY, Some(&serde_json::to_string(&list).map_err(|e| e.to_string())?)).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub names: Vec<String>,
    /// Where values are kept ("macOS Keychain").
    pub storage: &'static str,
}

#[tauri::command]
pub async fn vault_list(state: State<'_, Db>) -> Result<VaultInfo, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    Ok(VaultInfo { names: names(&conn), storage: backend::STORAGE })
}

#[tauri::command]
pub async fn vault_set(state: State<'_, Db>, name: String, value: String) -> Result<(), String> {
    let name = name.trim().to_string();
    if !valid_name(&name) {
        return Err("Use letters, digits, _ - or . (up to 64) for the secret's name.".into());
    }
    if value.len() > 64 * 1024 {
        return Err("That secret is too large (over 64 KB).".into());
    }
    // Keychain calls can wait on a macOS permission prompt: keep them off the main thread.
    {
        let (n, v) = (name.clone(), value.clone());
        tokio::task::spawn_blocking(move || backend::set(&n, &v)).await.map_err(|e| e.to_string())??;
    }
    if let Ok(mut c) = cache().write() {
        c.insert(name.clone(), value);
    }
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    let mut list = names(&conn);
    list.push(name);
    save_names(&conn, list)
}

/// Reveal one value (the user clicked the eye).
#[tauri::command]
pub async fn vault_get(name: String) -> Result<String, String> {
    let n = name.clone();
    tokio::task::spawn_blocking(move || lookup(&n))
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("There's no secret named {name} in the vault."))
}

#[tauri::command]
pub async fn vault_delete(state: State<'_, Db>, name: String) -> Result<(), String> {
    {
        let n = name.clone();
        tokio::task::spawn_blocking(move || backend::delete(&n)).await.map_err(|e| e.to_string())?;
    }
    if let Ok(mut c) = cache().write() {
        c.remove(&name);
    }
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    save_names(&conn, names(&conn).into_iter().filter(|n| n != &name).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_values_and_lookup() {
        assert!(valid_name("stripe.key-2") && !valid_name("") && !valid_name("a b") && !valid_name(&"x".repeat(65)));
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);").unwrap();
        backend::set("api_token", "s3cr3t").unwrap();
        save_names(&conn, vec!["b".into(), "api_token".into(), "b".into()]).unwrap();
        assert_eq!(names(&conn), vec!["api_token", "b"]);
        assert_eq!(lookup("api_token").as_deref(), Some("s3cr3t"));
        assert_eq!(lookup("bad name"), None);
        backend::delete("api_token");
        assert_eq!(lookup("api_token").as_deref(), Some("s3cr3t"), "cached for the session");
        if let Ok(mut c) = cache().write() {
            c.remove("api_token");
        }
        assert_eq!(lookup("api_token"), None);
    }

    #[test]
    fn requests_resolve_vault_references() {
        backend::set("stripe", "sk_test_123").unwrap();
        let req: crate::model::HttpRequest = serde_json::from_str(
            r#"{"url":"https://api.test/{{ vault:stripe }}","headers":[{"enabled":true,"key":"Authorization","value":"Bearer {{vault:stripe}}"},{"enabled":true,"key":"X","value":"{{vault:missing}}"}]}"#,
        )
        .unwrap();
        // A variable named "vault:stripe" can't shadow the Keychain value.
        let vars = HashMap::from([("vault:stripe".to_string(), "from-env".to_string())]);
        let out = crate::commands::substitute_request(&req, &vars);
        assert_eq!(out.url, "https://api.test/sk_test_123");
        assert_eq!(out.headers[0].value, "Bearer sk_test_123");
        assert_eq!(out.headers[1].value, "{{vault:missing}}", "unknown secrets stay visible");
    }
}
