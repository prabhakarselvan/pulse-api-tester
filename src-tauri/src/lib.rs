//! Pulse — Tauri application entry point.

mod commands;
pub mod model;
pub mod net;
mod store;
mod visualizer;
mod mock;
mod mcp;
mod mqtt;
mod vault;
mod grpc;

use std::sync::Mutex;
use store::Db;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Install rustls' ring crypto provider as the process default.
    let _ = rustls::crypto::ring::default_provider().install_default();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // pm.visualizer pages, served with their own CSP (see visualizer.rs).
        .register_uri_scheme_protocol("pulseviz", |_ctx, request| visualizer::respond(&request))
        .setup(|app| {
            // Open the SQLite database in the app data directory.
            let dir = app
                .path()
                .app_data_dir()
                .expect("resolving app data directory");
            std::fs::create_dir_all(&dir).expect("creating app data directory");
            let db_path = dir.join("pulse.db");
            let conn = store::open(&db_path).expect("opening pulse database");
            commands::load_net_settings(&conn);
            app.manage(Db(Mutex::new(conn)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::send_request,
            commands::probe_request,
            commands::oauth2_token,
            commands::list_cookies,
            commands::clear_cookies,
            commands::delete_cookie,
            commands::cookies_for_url,
            commands::get_ui_pref,
            commands::get_net_settings,
            commands::set_net_settings,
            commands::detect_system_proxy,
            commands::perf_request,
            commands::notify,
            commands::trash_put,
            commands::list_trash,
            commands::get_trash,
            commands::delete_trash,
            mcp::mcp_connect,
            mcp::mcp_request,
            mcp::mcp_close,
            mqtt::mqtt_connect,
            mqtt::mqtt_subscribe,
            mqtt::mqtt_unsubscribe,
            mqtt::mqtt_publish,
            mqtt::mqtt_disconnect,
            grpc::grpc_call,
            commands::resolve_text,
            grpc::grpc_start,
            grpc::grpc_send,
            grpc::grpc_end,
            grpc::grpc_cancel,
            vault::vault_list,
            vault::vault_set,
            vault::vault_get,
            vault::vault_delete,
            mock::mock_start,
            mock::mock_stop,
            mock::mock_status,
            commands::open_external,
            commands::oauth2_browser_authorize,
            commands::set_ui_pref,
            commands::default_request_headers,
            visualizer::set_visualization,
            visualizer::set_pdf_preview,
            commands::set_cookie,
            commands::remove_cookies_for_url,
            commands::cookies_enabled,
            commands::set_cookies_enabled,
            commands::write_file,
            commands::save_request,
            commands::list_saved,
            commands::delete_saved,
            commands::list_history,
            commands::clear_history,
            commands::new_id,
            commands::list_envs,
            commands::save_env,
            commands::delete_env,
            commands::get_active_env,
            commands::set_active_env,
            commands::get_globals,
            commands::set_globals,
            commands::list_collections,
            commands::save_collection,
            commands::delete_collection,
            commands::read_text_file,
            commands::geo_lookup,
            commands::fetch_wsdl,
            net::realtime::ws_connect,
            net::realtime::ws_send,
            net::realtime::ws_close,
            net::realtime::sse_connect,
            net::realtime::sse_close,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Pulse");
}
