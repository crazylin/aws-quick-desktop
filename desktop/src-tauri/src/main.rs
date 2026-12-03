#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, OpenOptions};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DEFAULT_PORT: u16 = 3456;

/// Injected into every page of the main window; it only activates on http://127.0.0.1/dashboard.
const IMPORT_BUTTON_JS: &str = include_str!("../inject/import-button.js");

struct Gateway {
    child: Mutex<Option<Child>>,
    port: Mutex<u16>,
}

fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Strip the `\\?\` verbatim prefix, which Node's ESM loader does not like.
fn clean(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy().to_string();
    match s.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => p,
    }
}

/// User-writable root: holds .env, data/ (credentials, hot-update releases) and gateway.log.
fn app_root() -> PathBuf {
    #[cfg(windows)]
    let base = PathBuf::from(std::env::var("APPDATA").unwrap_or_else(|_| ".".into()));
    #[cfg(target_os = "macos")]
    let base = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
        .join("Library")
        .join("Application Support");
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
                .join(".local")
                .join("share")
        });
    base.join("AwsQuickDesktop")
}

fn resource_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = clean(app.path().resource_dir().map_err(|e| e.to_string())?);
    for c in [base.join("resources"), base.clone()] {
        if c.join("gateway").join("dist").join("src").join("bootstrap.js").exists() {
            return Ok(c);
        }
    }
    Err(format!("找不到网关资源目录: {}", base.display()))
}

fn pick_port() -> u16 {
    if TcpListener::bind(("127.0.0.1", DEFAULT_PORT)).is_ok() {
        return DEFAULT_PORT;
    }
    TcpListener::bind(("127.0.0.1", 0))
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(DEFAULT_PORT)
}

fn set_status(app: &AppHandle, msg: &str) {
    if let Some(w) = app.get_webview_window("main") {
        let js = format!(
            "var e=document.getElementById('msg'); if(e) e.textContent={};",
            serde_json::to_string(msg).unwrap_or_else(|_| "\"\"".into())
        );
        let _ = w.eval(&js);
    }
}

fn navigate(app: &AppHandle, port: u16) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(&format!(
            "window.location.replace('http://127.0.0.1:{}/dashboard')",
            port
        ));
    }
}

fn show_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Put the gateway into a Job Object with KILL_ON_JOB_CLOSE: if this shell dies for any reason
/// (crash, Task Manager "End task"), Windows kills the whole gateway tree instead of orphaning it.
/// The job handle is intentionally leaked so it lives exactly as long as this process.
#[cfg(windows)]
fn bind_to_kill_job(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE);
    }
}

fn spawn_gateway(app: &AppHandle) -> Result<(Child, u16), String> {
    let res = resource_root(app)?;
    let node = res.join("node").join(if cfg!(windows) { "node.exe" } else { "node" });
    let boot = res.join("gateway").join("dist").join("src").join("bootstrap.js");
    if !node.exists() {
        return Err(format!("缺少 node 运行时: {}", node.display()));
    }

    let root = app_root();
    let data = root.join("data");
    fs::create_dir_all(&data).map_err(|e| format!("创建数据目录失败: {e}"))?;
    let env_file = root.join(".env");
    if !env_file.exists() {
        fs::write(&env_file, "# AWS Quick Desktop 配置（网关会读写此文件）\n")
            .map_err(|e| format!("创建 .env 失败: {e}"))?;
    }
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("gateway.log"))
        .map_err(|e| format!("打开日志失败: {e}"))?;
    let log2 = log.try_clone().map_err(|e| e.to_string())?;

    let port = pick_port();
    let mut cmd = Command::new(&node);
    cmd.arg(&boot)
        .current_dir(&root)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("DATA_DIR", &data)
        .env("ENV_FILE_PATH", &env_file)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log2));
    hide_console(&mut cmd);
    // Make the gateway its own process-group leader so kill_gateway can signal the whole tree.
    #[cfg(unix)]
    cmd.process_group(0);
    let child = cmd.spawn().map_err(|e| format!("启动 node 失败: {e}"))?;
    #[cfg(windows)]
    bind_to_kill_job(&child);
    Ok((child, port))
}

fn wait_ready(app: &AppHandle, port: u16) -> Result<(), String> {
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().map_err(|_| "bad addr".to_string())?;
    let deadline = Instant::now() + Duration::from_secs(60);
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok() {
            return Ok(());
        }
        {
            let gw = app.state::<Gateway>();
            let mut guard = gw.child.lock().unwrap();
            if let Some(c) = guard.as_mut() {
                if let Ok(Some(st)) = c.try_wait() {
                    return Err(format!("网关进程已退出 ({st})，详见 {}", app_root().join("gateway.log").display()));
                }
            }
        }
        thread::sleep(Duration::from_millis(300));
    }
    Err("等待网关启动超时（60 秒）".into())
}

fn start_gateway(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(800));
        set_status(&app, "正在启动网关…");
        match spawn_gateway(&app) {
            Ok((child, port)) => {
                {
                    let gw = app.state::<Gateway>();
                    *gw.child.lock().unwrap() = Some(child);
                    *gw.port.lock().unwrap() = port;
                }
                match wait_ready(&app, port) {
                    Ok(()) => navigate(&app, port),
                    Err(e) => set_status(&app, &format!("启动失败：{e}")),
                }
            }
            Err(e) => set_status(&app, &format!("启动失败：{e}")),
        }
    });
}

/// Kill the whole process tree (bootstrap.js forks server.js).
fn kill_gateway(app: &AppHandle) {
    let gw = app.state::<Gateway>();
    let taken = gw.child.lock().unwrap().take();
    if let Some(mut c) = taken {
        let pid = c.id().to_string();
        #[cfg(windows)]
        {
            let mut k = Command::new("taskkill");
            k.args(["/PID", pid.as_str(), "/T", "/F"]);
            hide_console(&mut k);
            let _ = k.status();
        }
        #[cfg(unix)]
        {
            let group = format!("-{pid}");
            let _ = Command::new("kill").args(["-KILL", "--", group.as_str()]).status();
        }
        let _ = c.kill();
        let _ = c.wait();
    }
}

fn open_target(target: &str) {
    #[cfg(windows)]
    let mut c = {
        let mut c = Command::new("cmd");
        c.args(["/C", "start", "", target]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut c = {
        let mut c = Command::new("open");
        c.arg(target);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut c = {
        let mut c = Command::new("xdg-open");
        c.arg(target);
        c
    };
    hide_console(&mut c);
    let _ = c.spawn();
}

fn open_in_browser(app: &AppHandle) {
    let port = *app.state::<Gateway>().port.lock().unwrap();
    open_target(&format!("http://127.0.0.1:{port}/dashboard"));
}

fn open_data_dir() {
    open_target(&app_root().to_string_lossy());
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_window(app);
        }))
        .manage(Gateway {
            child: Mutex::new(None),
            port: Mutex::new(DEFAULT_PORT),
        })
        .setup(|app| {
            // Main window is created here (not from config) so we can attach the injected script.
            let win_cfg = app.config().app.windows[0].clone();
            tauri::WebviewWindowBuilder::from_config(app.handle(), &win_cfg)?
                .initialization_script(IMPORT_BUTTON_JS)
                .build()?;

            let open = MenuItem::with_id(app, "open", "打开管理台", true, None::<&str>)?;
            let browser = MenuItem::with_id(app, "browser", "在浏览器中打开", true, None::<&str>)?;
            let restart = MenuItem::with_id(app, "restart", "重启网关", true, None::<&str>)?;
            let data = MenuItem::with_id(app, "data", "打开数据目录（日志 / 配置）", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &browser, &restart, &data, &quit])?;

            let mut tray = TrayIconBuilder::new()
                .tooltip("AWS Quick Desktop")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_window(app),
                    "browser" => open_in_browser(app),
                    "restart" => {
                        kill_gateway(app);
                        set_status(app, "正在重启网关…");
                        start_gateway(app);
                    }
                    "data" => open_data_dir(),
                    "quit" => {
                        kill_gateway(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_window(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            start_gateway(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Close button hides to tray; use the tray menu to quit.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            kill_gateway(app);
        }
    });
}
