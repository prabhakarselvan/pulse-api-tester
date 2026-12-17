//! Local persistence (SQLite via rusqlite): saved requests + request history.
//!
//! The database lives in the app data directory. Requests are stored as JSON
//! blobs so the schema stays stable as the request model evolves.

use crate::model::{Collection, CollectionExtra, HistoryEntry, KeyValue, SavedEnvironment, SavedRequest};
use rusqlite::{params, Connection};
use std::path::Path;
use std::sync::Mutex;

/// Managed Tauri state wrapping the SQLite connection.
pub struct Db(pub Mutex<Connection>);

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS saved_requests (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    request     TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS history (
    id          TEXT PRIMARY KEY,
    request     TEXT NOT NULL,
    status      INTEGER,
    total_ms    REAL NOT NULL,
    ok          INTEGER NOT NULL,
    created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_created ON history(created_at DESC);
CREATE TABLE IF NOT EXISTS environments (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    variables   TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collections (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    items       TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    auth        TEXT NOT NULL DEFAULT '{}',
    extra       TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS trash (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL,
    name            TEXT NOT NULL,
    collection_id   TEXT NOT NULL DEFAULT '',
    collection_name TEXT NOT NULL DEFAULT '',
    parent_id       TEXT NOT NULL DEFAULT '',
    payload         TEXT NOT NULL,
    deleted_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trash_deleted ON trash(deleted_at DESC);
"#;

/// Deleted things are kept this long, and at most this many.
pub const TRASH_DAYS: i64 = 30;
pub const TRASH_MAX: i64 = 500;

/// A deleted collection, folder, request or environment, kept for restoring.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashEntry {
    #[serde(default)]
    pub id: String,
    /// "collection" | "folder" | "request" | "environment"
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub collection_id: String,
    #[serde(default)]
    pub collection_name: String,
    /// The folder it was in ("" = top level).
    #[serde(default)]
    pub parent_id: String,
    /// The deleted object as JSON (left out of listings).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub payload: String,
    #[serde(default)]
    pub deleted_at: i64,
    #[serde(default)]
    pub size: usize,
}

pub fn trash_put(conn: &Connection, e: &TrashEntry) -> anyhow::Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO trash (id, kind, name, collection_id, collection_name, parent_id, payload, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![e.id, e.kind, e.name, e.collection_id, e.collection_name, e.parent_id, e.payload, e.deleted_at],
    )?;
    trash_prune(conn, e.deleted_at)?;
    Ok(())
}

/// Drop entries older than the retention period, and the oldest past the cap.
pub fn trash_prune(conn: &Connection, now: i64) -> anyhow::Result<()> {
    conn.execute("DELETE FROM trash WHERE deleted_at < ?1", params![now - TRASH_DAYS * 86_400_000])?;
    conn.execute(
        "DELETE FROM trash WHERE id NOT IN (SELECT id FROM trash ORDER BY deleted_at DESC LIMIT ?1)",
        params![TRASH_MAX],
    )?;
    Ok(())
}

pub fn trash_list(conn: &Connection) -> anyhow::Result<Vec<TrashEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, name, collection_id, collection_name, parent_id, length(payload), deleted_at FROM trash ORDER BY deleted_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(TrashEntry {
            id: r.get(0)?,
            kind: r.get(1)?,
            name: r.get(2)?,
            collection_id: r.get(3)?,
            collection_name: r.get(4)?,
            parent_id: r.get(5)?,
            payload: String::new(),
            size: r.get::<_, i64>(6)? as usize,
            deleted_at: r.get(7)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn trash_get(conn: &Connection, id: &str) -> anyhow::Result<Option<TrashEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, name, collection_id, collection_name, parent_id, payload, deleted_at FROM trash WHERE id = ?1",
    )?;
    let mut rows = stmt.query_map(params![id], |r| {
        let payload: String = r.get(6)?;
        Ok(TrashEntry {
            id: r.get(0)?,
            kind: r.get(1)?,
            name: r.get(2)?,
            collection_id: r.get(3)?,
            collection_name: r.get(4)?,
            parent_id: r.get(5)?,
            size: payload.len(),
            payload,
            deleted_at: r.get(7)?,
        })
    })?;
    Ok(rows.next().transpose()?)
}

/// Delete one entry, or (None) empty the trash.
pub fn trash_delete(conn: &Connection, id: Option<&str>) -> anyhow::Result<usize> {
    Ok(match id {
        Some(id) => conn.execute("DELETE FROM trash WHERE id = ?1", params![id])?,
        None => conn.execute("DELETE FROM trash", [])?,
    })
}

/// Open (creating if needed) the database and ensure the schema exists.
pub fn open(path: &Path) -> anyhow::Result<Connection> {
    let conn = Connection::open(path)?;
    init(&conn)?;
    Ok(conn)
}

/// Create the schema if needed and apply idempotent column migrations.
fn init(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(SCHEMA)?;
    // Migration: add the collection-level `auth` column to pre-existing DBs.
    // `CREATE TABLE IF NOT EXISTS` won't add a column to an existing table, so
    // ALTER it and ignore the "duplicate column" error when it's already there.
    let _ = conn.execute(
        "ALTER TABLE collections ADD COLUMN auth TEXT NOT NULL DEFAULT '{}'",
        [],
    );
    // Migration: collection variables, scripts and docs live in one JSON column.
    let _ = conn.execute(
        "ALTER TABLE collections ADD COLUMN extra TEXT NOT NULL DEFAULT '{}'",
        [],
    );
    let _ = trash_prune(conn, crate::model::now_millis());
    Ok(())
}

pub fn save_request(conn: &Connection, item: &SavedRequest) -> anyhow::Result<()> {
    let request_json = serde_json::to_string(&item.request)?;
    conn.execute(
        "INSERT INTO saved_requests (id, name, request, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            request = excluded.request,
            updated_at = excluded.updated_at",
        params![
            item.id,
            item.name,
            request_json,
            item.created_at,
            item.updated_at
        ],
    )?;
    Ok(())
}

pub fn list_saved(conn: &Connection) -> anyhow::Result<Vec<SavedRequest>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, request, created_at, updated_at
         FROM saved_requests ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        let request_json: String = row.get(2)?;
        let request = serde_json::from_str(&request_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(e))
        })?;
        Ok(SavedRequest {
            id: row.get(0)?,
            name: row.get(1)?,
            request,
            created_at: row.get(3)?,
            updated_at: row.get(4)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        // Skip a single un-deserializable row rather than failing the whole list
        // (one corrupt/legacy blob must not hide every other saved item).
        if let Ok(v) = r {
            out.push(v);
        }
    }
    Ok(out)
}

pub fn delete_saved(conn: &Connection, id: &str) -> anyhow::Result<()> {
    conn.execute("DELETE FROM saved_requests WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn add_history(conn: &Connection, entry: &HistoryEntry) -> anyhow::Result<()> {
    let request_json = serde_json::to_string(&entry.request)?;
    conn.execute(
        "INSERT INTO history (id, request, status, total_ms, ok, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            entry.id,
            request_json,
            entry.status,
            entry.total_ms,
            entry.ok as i64,
            entry.created_at
        ],
    )?;
    // Keep history bounded (most recent 500 entries).
    conn.execute(
        "DELETE FROM history WHERE id NOT IN
            (SELECT id FROM history ORDER BY created_at DESC LIMIT 500)",
        [],
    )?;
    Ok(())
}

pub fn list_history(conn: &Connection, limit: i64) -> anyhow::Result<Vec<HistoryEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, request, status, total_ms, ok, created_at
         FROM history ORDER BY created_at DESC LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit], |row| {
        let request_json: String = row.get(1)?;
        let request = serde_json::from_str(&request_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, Box::new(e))
        })?;
        let ok_int: i64 = row.get(4)?;
        Ok(HistoryEntry {
            id: row.get(0)?,
            request,
            status: row.get(2)?,
            total_ms: row.get(3)?,
            ok: ok_int != 0,
            created_at: row.get(5)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        // Skip a single un-deserializable row rather than failing the whole list
        // (one corrupt/legacy blob must not hide every other saved item).
        if let Ok(v) = r {
            out.push(v);
        }
    }
    Ok(out)
}

pub fn clear_history(conn: &Connection) -> anyhow::Result<()> {
    conn.execute("DELETE FROM history", [])?;
    Ok(())
}

// --- Environments ----------------------------------------------------------

pub fn save_env(conn: &Connection, item: &SavedEnvironment) -> anyhow::Result<()> {
    let vars_json = serde_json::to_string(&item.variables)?;
    conn.execute(
        "INSERT INTO environments (id, name, variables, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            variables = excluded.variables,
            updated_at = excluded.updated_at",
        params![item.id, item.name, vars_json, item.created_at, item.updated_at],
    )?;
    Ok(())
}

pub fn list_envs(conn: &Connection) -> anyhow::Result<Vec<SavedEnvironment>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, variables, created_at, updated_at
         FROM environments ORDER BY name ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        let vars_json: String = row.get(2)?;
        let variables = serde_json::from_str(&vars_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(e))
        })?;
        Ok(SavedEnvironment {
            id: row.get(0)?,
            name: row.get(1)?,
            variables,
            created_at: row.get(3)?,
            updated_at: row.get(4)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        // Skip a single un-deserializable row rather than failing the whole list
        // (one corrupt/legacy blob must not hide every other saved item).
        if let Ok(v) = r {
            out.push(v);
        }
    }
    Ok(out)
}

pub fn delete_env(conn: &Connection, id: &str) -> anyhow::Result<()> {
    conn.execute("DELETE FROM environments WHERE id = ?1", params![id])?;
    Ok(())
}

// --- Collections -----------------------------------------------------------

pub fn save_collection(conn: &Connection, item: &Collection) -> anyhow::Result<()> {
    let items_json = serde_json::to_string(&item.items)?;
    let auth_json = serde_json::to_string(&item.auth)?;
    let extra_json = serde_json::to_string(&CollectionExtra {
        variables: item.variables.clone(),
        description: item.description.clone(),
        pre_request_script: item.pre_request_script.clone(),
        post_response_script: item.post_response_script.clone(),
        pinned_env_id: item.pinned_env_id.clone(),
    })?;
    conn.execute(
        "INSERT INTO collections (id, name, items, auth, extra, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            items = excluded.items,
            auth = excluded.auth,
            extra = excluded.extra,
            updated_at = excluded.updated_at",
        params![
            item.id,
            item.name,
            items_json,
            auth_json,
            extra_json,
            item.created_at,
            item.updated_at
        ],
    )?;
    Ok(())
}

pub fn list_collections(conn: &Connection) -> anyhow::Result<Vec<Collection>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, items, created_at, updated_at, auth, extra
         FROM collections ORDER BY name ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        let items_json: String = row.get(2)?;
        let items = serde_json::from_str(&items_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(e))
        })?;
        // `auth`/`extra` columns may be '{}' on rows written before the migrations.
        let auth_json: String = row.get(5).unwrap_or_else(|_| "{}".to_string());
        let auth = serde_json::from_str(&auth_json).unwrap_or_default();
        let extra_json: String = row.get(6).unwrap_or_else(|_| "{}".to_string());
        let extra: CollectionExtra = serde_json::from_str(&extra_json).unwrap_or_default();
        Ok(Collection {
            id: row.get(0)?,
            name: row.get(1)?,
            items,
            auth,
            variables: extra.variables,
            description: extra.description,
            pre_request_script: extra.pre_request_script,
            post_response_script: extra.post_response_script,
            pinned_env_id: extra.pinned_env_id,
            created_at: row.get(3)?,
            updated_at: row.get(4)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        // Skip a single un-deserializable row rather than failing the whole list
        // (one corrupt/legacy blob must not hide every other saved item).
        if let Ok(v) = r {
            out.push(v);
        }
    }
    Ok(out)
}

pub fn delete_collection(conn: &Connection, id: &str) -> anyhow::Result<()> {
    conn.execute("DELETE FROM collections WHERE id = ?1", params![id])?;
    Ok(())
}

// --- Settings (key/value) --------------------------------------------------

pub fn get_setting(conn: &Connection, key: &str) -> anyhow::Result<Option<String>> {
    let mut stmt = conn.prepare("SELECT value FROM settings WHERE key = ?1")?;
    let mut rows = stmt.query(params![key])?;
    if let Some(row) = rows.next()? {
        Ok(Some(row.get(0)?))
    } else {
        Ok(None)
    }
}

pub fn set_setting(conn: &Connection, key: &str, value: Option<&str>) -> anyhow::Result<()> {
    match value {
        Some(v) => {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, v],
            )?;
        }
        None => {
            conn.execute("DELETE FROM settings WHERE key = ?1", params![key])?;
        }
    }
    Ok(())
}

// --- Global variables ------------------------------------------------------

/// Global variables (Postman's "Globals"): one list, independent of any
/// environment, kept as JSON in the settings table.
pub fn get_globals(conn: &Connection) -> anyhow::Result<Vec<KeyValue>> {
    Ok(match get_setting(conn, "globals")? {
        Some(json) => serde_json::from_str(&json).unwrap_or_default(),
        None => Vec::new(),
    })
}

pub fn set_globals(conn: &Connection, vars: &[KeyValue]) -> anyhow::Result<()> {
    let json = serde_json::to_string(vars)?;
    set_setting(conn, "globals", Some(&json))
}

#[cfg(test)]
mod tests {

    #[test]
    fn trash_keeps_lists_restores_and_prunes() {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        let now = crate::model::now_millis();
        let entry = |id: &str, at: i64| TrashEntry {
            id: id.into(),
            kind: "request".into(),
            name: format!("req {id}"),
            collection_id: "c".into(),
            collection_name: "Shop".into(),
            parent_id: "f".into(),
            payload: r#"{"id":"x"}"#.into(),
            deleted_at: at,
            size: 0,
        };
        trash_put(&conn, &entry("old", now - (TRASH_DAYS + 1) * 86_400_000)).unwrap();
        trash_put(&conn, &entry("a", now - 1000)).unwrap();
        trash_put(&conn, &entry("b", now)).unwrap();
        let list = trash_list(&conn).unwrap();
        assert_eq!(list.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["b", "a"], "newest first; expired entry pruned");
        assert!(list[0].payload.is_empty() && list[0].size == 10, "listing leaves the payload out");
        let got = trash_get(&conn, "a").unwrap().unwrap();
        assert_eq!((got.payload.as_str(), got.parent_id.as_str(), got.collection_name.as_str()), (r#"{"id":"x"}"#, "f", "Shop"));
        assert_eq!(trash_delete(&conn, Some("a")).unwrap(), 1);
        assert!(trash_get(&conn, "a").unwrap().is_none());
        for k in 0..(TRASH_MAX + 5) {
            trash_put(&conn, &entry(&format!("n{k}"), now + k)).unwrap();
        }
        assert_eq!(trash_list(&conn).unwrap().len() as i64, TRASH_MAX, "capped");
        assert_eq!(trash_delete(&conn, None).unwrap() as i64, TRASH_MAX);
    }
    use super::*;
    use crate::model::Auth;

    fn kv(k: &str, v: &str) -> KeyValue {
        KeyValue { enabled: true, key: k.into(), value: v.into(), ..Default::default() }
    }

    #[test]
    fn collection_extra_round_trips() {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        let col = Collection {
            id: "c1".into(),
            name: "Orders".into(),
            items: vec![],
            created_at: 1,
            updated_at: 2,
            auth: Auth::default(),
            variables: vec![kv("baseUrl", "https://api.test")],
            description: "# Orders API".into(),
            pre_request_script: "pm.variables.set('a','1')".into(),
            post_response_script: "pm.test('ok', () => {})".into(),
            pinned_env_id: "env-1".into(),
        };
        save_collection(&conn, &col).unwrap();
        let got = list_collections(&conn).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].variables[0].key, "baseUrl");
        assert_eq!(got[0].description, "# Orders API");
        assert!(got[0].pre_request_script.contains("pm.variables.set"));
        assert!(got[0].post_response_script.contains("pm.test"));
        assert_eq!(got[0].pinned_env_id, "env-1");
    }

    #[test]
    fn old_collections_table_migrates_and_keeps_rows() {
        let conn = Connection::open_in_memory().unwrap();
        // A pre-migration table: no auth / extra columns.
        conn.execute_batch(
            "CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, items TEXT NOT NULL,
                                       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
             INSERT INTO collections VALUES ('old', 'Legacy', '[]', 1, 1);",
        )
        .unwrap();
        init(&conn).unwrap();
        init(&conn).unwrap(); // idempotent
        let got = list_collections(&conn).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, "Legacy");
        assert!(got[0].variables.is_empty());
        assert!(got[0].pre_request_script.is_empty());
    }

    #[test]
    fn globals_round_trip() {
        let conn = Connection::open_in_memory().unwrap();
        init(&conn).unwrap();
        assert!(get_globals(&conn).unwrap().is_empty());
        set_globals(&conn, &[kv("token", "abc"), kv("region", "sg")]).unwrap();
        let g = get_globals(&conn).unwrap();
        assert_eq!(g.len(), 2);
        assert_eq!(g[1].value, "sg");
    }
}
