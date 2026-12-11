use std::sync::Mutex;
use std::time::Duration;

use tauri::Manager;
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::ShellExt;

struct SidecarState(Mutex<Option<CommandChild>>);

fn find_free_port() -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

fn wait_for_port(port: u16) -> bool {
    for _ in 0..150 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    false
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let port = find_free_port()?;
            let resource_dir = app.path().resource_dir()?;
            let app_root = resource_dir.join("resources").join("app");
            let server = app_root.join("tauri-entry.js");
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;

            let (mut rx, child) = app
                .shell()
                .sidecar("danmaku-node")?
                .args([server.to_string_lossy().into_owned()])
                .current_dir(&app_root)
                .env("PORT", port.to_string())
                .env("HOST", "127.0.0.1")
                .env("DATA_DIR", data_dir.to_string_lossy().into_owned())
                .kill_on_drop(true)
                .spawn()?;

            app.manage(SidecarState(Mutex::new(Some(child))));

            tauri::async_runtime::spawn(async move {
                while let Some(event) = rx.recv().await {
                    println!("[sidecar] {:?}", event);
                }
            });

            if !wait_for_port(port) {
                return Err("Node sidecar 未在 15 秒内启动".into());
            }

            let url = format!("http://127.0.0.1:{port}/");
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External(url.parse()?),
            )
            .title("弹幕聚合后台")
            .inner_size(1280.0, 860.0)
            .build()?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Tauri 启动失败");
}
