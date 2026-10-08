// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agenthome;
mod clientctl;
mod commands;
mod ctl;
mod desktophome;
mod hubctl;
mod installer;
mod logtail;
mod net;
mod procs;
mod runtimes;
mod settings;

use std::sync::{Arc, Mutex};
use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();

            // 早期版本把设置放在各平台的应用配置目录里，先搬进 ~/.allinai/desktop。
            let legacy = app.path().app_config_dir().ok();
            settings::migrate_legacy(legacy.map(|dir| dir.join("settings.json")));

            let loaded = settings::load();
            let mut catalog = runtimes::load_catalog();
            runtimes::refresh(&mut catalog);

            // 守护自启：探控制面有 3s 超时，不能占着 setup 线程。
            let autostart = loaded.clone();
            std::thread::spawn(move || commands::autostart_daemon(&autostart));

            app.manage(commands::DesktopState {
                settings: Mutex::new(loaded),
                tails: Mutex::new(std::collections::HashMap::new()),
                children: Arc::new(Mutex::new(std::collections::HashMap::new())),
                runtimes: Arc::new(Mutex::new(catalog)),
                installs: Arc::new(Mutex::new(std::collections::HashMap::new())),
            });
            let _ = handle;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_settings,
            commands::set_settings,
            commands::desktop_paths,
            commands::env_check,
            commands::control_health,
            commands::control_status,
            commands::control_approve,
            commands::control_sync,
            commands::control_respond_tool_approval,
            commands::cli_quick,
            commands::cli_stream,
            commands::cli_cancel,
            commands::daemon_pids,
            commands::daemon_spawn,
            commands::daemon_stop,
            commands::runs_list,
            commands::logs_tail,
            commands::runtime_catalog,
            commands::runtime_scan,
            commands::runtime_probe,
            commands::runtime_register,
            commands::runtime_activate,
            commands::runtime_remove,
            commands::runtime_available,
            commands::runtime_install,
            commands::runtime_cancel,
            commands::hub_status,
            commands::hub_spawn,
            commands::hub_stop,
            commands::open_external,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<commands::DesktopState>();
                logtail::stop_all(&state.tails);
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running agentkit-client-desktop");
}
