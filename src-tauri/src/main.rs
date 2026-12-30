#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod native_capture;

use native_capture::{CaptureSourceInfo, CaptureStartResult, NativeCaptureState};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_updater::UpdaterExt;

#[derive(Clone, Serialize)]
struct PttPayload {
    pressed: bool,
}

#[derive(Clone, Serialize)]
struct GlobalShortcutsResult {
    ptt: bool,
    mute: bool,
    deafen: bool,
}

#[derive(Clone, Serialize)]
struct SystemTelemetry {
    app_cpu_percent: f32,
    app_ram_mb: f64,
    app_process_count: usize,
    sys_cpu_percent: f32,
    sys_ram_percent: u32,
    sys_ram_used_gb: f64,
    sys_ram_total_gb: f64,
}

#[derive(Clone, Copy)]
struct CpuSample {
    idle: u64,
    kernel: u64,
    user: u64,
}

#[derive(Default)]
struct TelemetryMonitor {
    last_sys_cpu: Option<CpuSample>,
    last_app_times: HashMap<u32, u64>,
    last_app_instant: Option<Instant>,
}

struct CpuMonitorState(Mutex<TelemetryMonitor>);

#[derive(Clone, Serialize)]
struct UpdateStatusPayload {
    status: String,
    version: String,
    message: String,
    percent: u8,
}

struct PendingDeepLink(Mutex<Option<String>>);

#[cfg(target_os = "windows")]
#[link(name = "user32")]
extern "system" {
    fn GetAsyncKeyState(vkey: i32) -> i16;
}

#[cfg(target_os = "windows")]
#[link(name = "shell32")]
extern "system" {
    fn SHChangeNotify(w_event_id: i32, u_flags: u32, dw_item1: *const c_void, dw_item2: *const c_void);
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct FileTime {
    low: u32,
    high: u32,
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct MemoryStatusEx {
    dw_length: u32,
    dw_memory_load: u32,
    ull_total_phys: u64,
    ull_avail_phys: u64,
    ull_total_page_file: u64,
    ull_avail_page_file: u64,
    ull_total_virtual: u64,
    ull_avail_virtual: u64,
    ull_avail_extended_virtual: u64,
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *const u16,
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct SystemProcessInformation {
    next_entry_offset: u32,
    number_of_threads: u32,
    working_set_private_size: i64,
    hard_fault_count: u32,
    number_of_threads_high_watermark: u32,
    cycle_time: u64,
    create_time: i64,
    user_time: i64,
    kernel_time: i64,
    image_name: UnicodeString,
    base_priority: i32,
    unique_process_id: usize,
    inherited_from_unique_process_id: usize,
}

#[cfg(target_os = "windows")]
#[link(name = "ntdll")]
extern "system" {
    fn NtQuerySystemInformation(
        system_information_class: u32,
        system_information: *mut c_void,
        system_information_length: u32,
        return_length: *mut u32,
    ) -> i32;
}

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
extern "system" {
    fn GetSystemTimes(
        lp_idle_time: *mut FileTime,
        lp_kernel_time: *mut FileTime,
        lp_user_time: *mut FileTime,
    ) -> i32;
    fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    fn GetCurrentPackageFullName(package_full_name_length: *mut u32, package_full_name: *mut u16) -> i32;
}

/// Detecta em tempo real se o app está rodando dentro de um pacote MSIX/Microsoft Store.
/// Quando verdadeiro, o updater externo é desativado (a própria Store gerencia atualizações)
/// e o reparo manual de atalhos é ignorado.
#[cfg(target_os = "windows")]
fn is_running_in_msix_package() -> bool {
    const APPMODEL_ERROR_NO_PACKAGE: i32 = 15700;
    let mut len: u32 = 0;
    let rc = unsafe { GetCurrentPackageFullName(&mut len, std::ptr::null_mut()) };
    rc != APPMODEL_ERROR_NO_PACKAGE
}

#[cfg(not(target_os = "windows"))]
fn is_running_in_msix_package() -> bool {
    false
}

#[tauri::command]
fn is_store_package() -> bool {
    is_running_in_msix_package()
}

#[cfg(target_os = "windows")]
fn ft_to_u64(ft: &FileTime) -> u64 {
    ((ft.high as u64) << 32) | (ft.low as u64)
}

#[cfg(target_os = "windows")]
fn collect_app_tree_metrics(root_pid: u32) -> Vec<(u32, u64, u64)> {
    // NtQuerySystemInformation(SystemProcessInformation = 5) retorna exatamente o
    // WorkingSetPrivateSize (mesma coluna "Memória" do Gerenciador de Tarefas no Win10 e Win11)
    // e o tempo de CPU de todos os processos da árvore (incluindo subprocessos sandboxed do WebView2).
    let mut buf_len: usize = 1024 * 1024;
    for _ in 0..6 {
        let mut buf: Vec<u8> = vec![0u8; buf_len];
        let mut ret_len: u32 = 0;
        let status = unsafe {
            NtQuerySystemInformation(
                5,
                buf.as_mut_ptr() as *mut c_void,
                buf.len() as u32,
                &mut ret_len,
            )
        };
        if status == 0 {
            let mut all_procs: Vec<(u32, u32, u64, u64)> = Vec::new();
            let mut offset: usize = 0;
            let entry_size = std::mem::size_of::<SystemProcessInformation>();
            while offset.saturating_add(entry_size) <= buf.len() {
                let spi = unsafe {
                    std::ptr::read_unaligned(buf.as_ptr().add(offset) as *const SystemProcessInformation)
                };
                let pid = spi.unique_process_id as u32;
                let ppid = spi.inherited_from_unique_process_id as u32;
                let cpu_100ns = (spi.kernel_time.max(0) as u64)
                    .saturating_add(spi.user_time.max(0) as u64);
                let private_ws_bytes = spi.working_set_private_size.max(0) as u64;
                all_procs.push((pid, ppid, cpu_100ns, private_ws_bytes));

                let step = spi.next_entry_offset as usize;
                if step == 0 {
                    break;
                }
                match offset.checked_add(step) {
                    Some(next) if next > offset => offset = next,
                    _ => break,
                }
            }

            let mut tree = HashSet::new();
            tree.insert(root_pid);
            loop {
                let mut added = false;
                for &(pid, ppid, _, _) in &all_procs {
                    if tree.contains(&ppid) && !tree.contains(&pid) {
                        tree.insert(pid);
                        added = true;
                    }
                }
                if !added {
                    break;
                }
            }

            return all_procs
                .into_iter()
                .filter(|(pid, _, _, _)| tree.contains(pid))
                .map(|(pid, _, cpu, ws)| (pid, cpu, ws))
                .collect();
        }
        buf_len = (buf_len * 2).max((ret_len as usize).saturating_add(65536));
    }
    Vec::new()
}

#[cfg(target_os = "windows")]
fn read_windows_telemetry(monitor: &mut TelemetryMonitor) -> SystemTelemetry {
    // 1. CPU e RAM (Working Set Privado) da árvore de processos do Open Speak (igual ao Gerenciador de Tarefas)
    let procs = collect_app_tree_metrics(std::process::id());
    let now = Instant::now();
    let mut cur_app_times: HashMap<u32, u64> = HashMap::new();
    let mut total_app_ram_bytes: u64 = 0;
    let mut delta_app_cpu_100ns: u64 = 0;

    for &(pid, cpu_100ns, ram_bytes) in &procs {
        total_app_ram_bytes = total_app_ram_bytes.saturating_add(ram_bytes);
        if let Some(&prev_cpu) = monitor.last_app_times.get(&pid) {
            delta_app_cpu_100ns = delta_app_cpu_100ns.saturating_add(cpu_100ns.saturating_sub(prev_cpu));
        }
        cur_app_times.insert(pid, cpu_100ns);
    }

    let mut app_cpu_percent: f32 = 0.0;
    if let Some(prev_instant) = monitor.last_app_instant {
        let elapsed_100ns = now.duration_since(prev_instant).as_secs_f64() * 10_000_000.0;
        let num_cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1) as f64;
        if elapsed_100ns > 0.0 {
            app_cpu_percent =
                ((delta_app_cpu_100ns as f64 / (elapsed_100ns * num_cpus)) * 100.0).clamp(0.0, 100.0) as f32;
        }
    }
    monitor.last_app_times = cur_app_times;
    monitor.last_app_instant = Some(now);
    let app_ram_mb = total_app_ram_bytes as f64 / (1024.0 * 1024.0);
    let app_process_count = procs.len().max(1);

    // 2. CPU e RAM gerais do sistema (Windows)
    let mut sys_cpu_percent: f32 = 0.0;
    let mut idle_ft = FileTime { low: 0, high: 0 };
    let mut kernel_ft = FileTime { low: 0, high: 0 };
    let mut user_ft = FileTime { low: 0, high: 0 };

    if unsafe { GetSystemTimes(&mut idle_ft, &mut kernel_ft, &mut user_ft) } != 0 {
        let cur = CpuSample {
            idle: ft_to_u64(&idle_ft),
            kernel: ft_to_u64(&kernel_ft),
            user: ft_to_u64(&user_ft),
        };
        if let Some(last) = monitor.last_sys_cpu {
            let d_idle = cur.idle.saturating_sub(last.idle);
            let d_kernel = cur.kernel.saturating_sub(last.kernel);
            let d_user = cur.user.saturating_sub(last.user);
            let d_total = d_kernel.saturating_add(d_user);
            if d_total > 0 {
                let d_busy = d_total.saturating_sub(d_idle);
                sys_cpu_percent = ((d_busy as f64 / d_total as f64) * 100.0).clamp(0.0, 100.0) as f32;
            }
        }
        monitor.last_sys_cpu = Some(cur);
    }

    let mut mem = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };

    let mut sys_ram_percent: u32 = 0;
    let mut sys_ram_used_gb: f64 = 0.0;
    let mut sys_ram_total_gb: f64 = 0.0;

    if unsafe { GlobalMemoryStatusEx(&mut mem) } != 0 {
        sys_ram_percent = mem.dw_memory_load;
        let gb = 1024.0 * 1024.0 * 1024.0;
        sys_ram_total_gb = mem.ull_total_phys as f64 / gb;
        sys_ram_used_gb = mem.ull_total_phys.saturating_sub(mem.ull_avail_phys) as f64 / gb;
    }

    SystemTelemetry {
        app_cpu_percent,
        app_ram_mb,
        app_process_count,
        sys_cpu_percent,
        sys_ram_percent,
        sys_ram_used_gb,
        sys_ram_total_gb,
    }
}

#[cfg(not(target_os = "windows"))]
fn read_windows_telemetry(_monitor: &mut TelemetryMonitor) -> SystemTelemetry {
    SystemTelemetry {
        app_cpu_percent: 0.0,
        app_ram_mb: 0.0,
        app_process_count: 1,
        sys_cpu_percent: 0.0,
        sys_ram_percent: 0,
        sys_ram_used_gb: 0.0,
        sys_ram_total_gb: 0.0,
    }
}

#[tauri::command]
fn get_system_telemetry(cpu_state: State<'_, CpuMonitorState>) -> SystemTelemetry {
    if let Ok(mut guard) = cpu_state.0.lock() {
        return read_windows_telemetry(&mut guard);
    }
    SystemTelemetry {
        app_cpu_percent: 0.0,
        app_ram_mb: 0.0,
        app_process_count: 1,
        sys_cpu_percent: 0.0,
        sys_ram_percent: 0,
        sys_ram_used_gb: 0.0,
        sys_ram_total_gb: 0.0,
    }
}

#[cfg(target_os = "windows")]
fn is_vkey_down(vkey: i32) -> bool {
    unsafe { (GetAsyncKeyState(vkey) as u16 & 0x8000) != 0 }
}

#[cfg(not(target_os = "windows"))]
fn is_vkey_down(_vkey: i32) -> bool {
    false
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct MouseBind {
    vkey: i32,
    ctrl: bool,
    alt: bool,
    shift: bool,
}

#[derive(Default, Clone)]
struct MouseShortcutConfig {
    version: u64,
    ptt: Option<MouseBind>,
    mute: Option<MouseBind>,
    deafen: Option<MouseBind>,
}

struct MouseShortcutsState(Arc<Mutex<MouseShortcutConfig>>);

fn parse_mouse_shortcut(raw: &str) -> Option<MouseBind> {
    let mut vkey: Option<i32> = None;
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;

    for part in raw.split('+').map(|p| p.trim()).filter(|p| !p.is_empty()) {
        match part {
            "Ctrl" | "Control" => ctrl = true,
            "Alt" => alt = true,
            "Shift" => shift = true,
            "Mouse3" => vkey = Some(0x04), // VK_MBUTTON
            "Mouse4" => vkey = Some(0x05), // VK_XBUTTON1
            "Mouse5" => vkey = Some(0x06), // VK_XBUTTON2
            _ => return None,
        }
    }

    vkey.map(|vk| MouseBind {
        vkey: vk,
        ctrl,
        alt,
        shift,
    })
}

fn is_mouse_bind_active(bind: MouseBind) -> bool {
    if !is_vkey_down(bind.vkey) {
        return false;
    }
    if bind.ctrl && !is_vkey_down(0x11) {
        return false;
    }
    if bind.alt && !is_vkey_down(0x12) {
        return false;
    }
    if bind.shift && !is_vkey_down(0x10) {
        return false;
    }
    true
}

fn start_mouse_shortcut_watcher(app: AppHandle, shared: Arc<Mutex<MouseShortcutConfig>>) {
    std::thread::spawn(move || {
        let mut last_version: u64 = 0;
        let mut ptt_was_down = false;
        let mut mute_was_down = false;
        let mut deafen_was_down = false;

        loop {
            let cfg = match shared.lock() {
                Ok(guard) => guard.clone(),
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
            };

            if cfg.version != last_version {
                last_version = cfg.version;
                // Evita disparo acidental enquanto o usuário ainda está soltando o botão que acabou de bindar
                mute_was_down = cfg.mute.map(is_mouse_bind_active).unwrap_or(false);
                deafen_was_down = cfg.deafen.map(is_mouse_bind_active).unwrap_or(false);
                if cfg.ptt.is_none() && ptt_was_down {
                    ptt_was_down = false;
                    let _ = app.emit("global-ptt", PttPayload { pressed: false });
                }
            }

            let any_active = cfg.ptt.is_some() || cfg.mute.is_some() || cfg.deafen.is_some();
            if !any_active {
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }

            if let Some(bind) = cfg.ptt {
                let down = is_mouse_bind_active(bind);
                if down != ptt_was_down {
                    ptt_was_down = down;
                    let _ = app.emit("global-ptt", PttPayload { pressed: down });
                }
            }

            if let Some(bind) = cfg.mute {
                let down = is_mouse_bind_active(bind);
                if down && !mute_was_down {
                    let _ = app.emit("global-toggle-mute", ());
                }
                mute_was_down = down;
            }

            if let Some(bind) = cfg.deafen {
                let down = is_mouse_bind_active(bind);
                if down && !deafen_was_down {
                    let _ = app.emit("global-toggle-deafen", ());
                }
                deafen_was_down = down;
            }

            std::thread::sleep(Duration::from_millis(15));
        }
    });
}

fn extract_deep_link(args: &[String]) -> Option<String> {
    args.iter()
        .find(|arg| arg.to_lowercase().starts_with("openspeak://"))
        .cloned()
}

fn map_js_key_part(code: &str) -> String {
    if let Some(letter) = code.strip_prefix("Key") {
        return letter.to_uppercase();
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        return digit.to_string();
    }
    match code {
        "Ctrl" | "Control" => "Control".to_string(),
        "Alt" => "Alt".to_string(),
        "Shift" => "Shift".to_string(),
        "Space" => "Space".to_string(),
        "Backquote" => "`".to_string(),
        other => other.to_string(),
    }
}

fn map_js_shortcut_to_tauri(raw: &str) -> String {
    raw.split('+')
        .map(|part| map_js_key_part(part.trim()))
        .filter(|part| !part.is_empty())
        .collect::<Vec<String>>()
        .join("+")
}

#[tauri::command]
fn set_global_shortcuts(
    app: AppHandle,
    mouse_state: State<'_, MouseShortcutsState>,
    ptt_enabled: bool,
    ptt_shortcut: String,
    mute_shortcut: String,
    deafen_shortcut: String,
) -> Result<GlobalShortcutsResult, String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut mouse_cfg = MouseShortcutConfig::default();
    let mut result = GlobalShortcutsResult {
        ptt: false,
        mute: false,
        deafen: false,
    };

    if ptt_enabled && !ptt_shortcut.trim().is_empty() {
        if let Some(mbind) = parse_mouse_shortcut(&ptt_shortcut) {
            mouse_cfg.ptt = Some(mbind);
            result.ptt = true;
        } else {
            let shortcut = map_js_shortcut_to_tauri(&ptt_shortcut);
            if !shortcut.is_empty() {
                if gs
                    .on_shortcut(shortcut.as_str(), move |app_handle, _shortcut, event| {
                        let pressed = matches!(event.state(), ShortcutState::Pressed);
                        let _ = app_handle.emit("global-ptt", PttPayload { pressed });
                    })
                    .is_ok()
                {
                    result.ptt = true;
                }
            }
        }
    }

    if !mute_shortcut.trim().is_empty() {
        if let Some(mbind) = parse_mouse_shortcut(&mute_shortcut) {
            mouse_cfg.mute = Some(mbind);
            result.mute = true;
        } else {
            let shortcut = map_js_shortcut_to_tauri(&mute_shortcut);
            if !shortcut.is_empty() {
                if gs
                    .on_shortcut(shortcut.as_str(), move |app_handle, _shortcut, event| {
                        if matches!(event.state(), ShortcutState::Pressed) {
                            let _ = app_handle.emit("global-toggle-mute", ());
                        }
                    })
                    .is_ok()
                {
                    result.mute = true;
                }
            }
        }
    }

    if !deafen_shortcut.trim().is_empty() {
        if let Some(mbind) = parse_mouse_shortcut(&deafen_shortcut) {
            mouse_cfg.deafen = Some(mbind);
            result.deafen = true;
        } else {
            let shortcut = map_js_shortcut_to_tauri(&deafen_shortcut);
            if !shortcut.is_empty() {
                if gs
                    .on_shortcut(shortcut.as_str(), move |app_handle, _shortcut, event| {
                        if matches!(event.state(), ShortcutState::Pressed) {
                            let _ = app_handle.emit("global-toggle-deafen", ());
                        }
                    })
                    .is_ok()
                {
                    result.deafen = true;
                }
            }
        }
    }

    if let Ok(mut guard) = mouse_state.0.lock() {
        mouse_cfg.version = guard.version.wrapping_add(1);
        *guard = mouse_cfg;
    }

    Ok(result)
}

#[tauri::command]
fn take_pending_deep_link(state: State<'_, PendingDeepLink>) -> Option<String> {
    if let Ok(mut guard) = state.0.lock() {
        return guard.take();
    }
    None
}

async fn run_auto_update(app: AppHandle, silent_when_latest: bool) -> Result<String, String> {
    if is_running_in_msix_package() {
        if !silent_when_latest {
            let _ = app.emit(
                "update-status",
                UpdateStatusPayload {
                    status: "up-to-date".to_string(),
                    version: String::new(),
                    message: "As atualizações são gerenciadas automaticamente pela Microsoft Store."
                        .to_string(),
                    percent: 0,
                },
            );
        }
        return Ok("managed-by-store".to_string());
    }

    let updater = app
        .updater()
        .map_err(|e| format!("Updater indisponível: {}", e))?;

    match updater.check().await {
        Ok(Some(update)) => {
            let new_ver = update.version.clone();
            let _ = app.emit(
                "update-status",
                UpdateStatusPayload {
                    status: "downloading".to_string(),
                    version: new_ver.clone(),
                    message: format!("Nova versão v{} encontrada! Baixando atualização...", new_ver),
                    percent: 0,
                },
            );

            let progress_app = app.clone();
            let progress_ver = new_ver.clone();
            let mut downloaded: u64 = 0;

            if let Err(err) = update
                .download_and_install(
                    move |chunk_len, content_len| {
                        downloaded += chunk_len as u64;
                        if let Some(total) = content_len {
                            if total > 0 {
                                let pct = ((downloaded * 100) / total).min(100) as u8;
                                let _ = progress_app.emit(
                                    "update-status",
                                    UpdateStatusPayload {
                                        status: "downloading".to_string(),
                                        version: progress_ver.clone(),
                                        message: String::new(),
                                        percent: pct,
                                    },
                                );
                            }
                        }
                    },
                    || {},
                )
                .await
            {
                let err_msg = format!("Erro ao instalar atualização: {}", err);
                let _ = app.emit(
                    "update-status",
                    UpdateStatusPayload {
                        status: "error".to_string(),
                        version: new_ver,
                        message: err_msg.clone(),
                        percent: 0,
                    },
                );
                return Err(err_msg);
            }

            let _ = app.emit(
                "update-status",
                UpdateStatusPayload {
                    status: "restarting".to_string(),
                    version: new_ver,
                    message: "Atualização instalada! Reiniciando Ricardinho Speak...".to_string(),
                    percent: 100,
                },
            );

            if let Some(cap) = app.try_state::<NativeCaptureState>() {
                cap.stop_active();
            }
            let _ = app.emit("app-closing", ());
            std::thread::sleep(Duration::from_millis(250));
            app.restart();
        }
        Ok(None) => {
            if !silent_when_latest {
                let _ = app.emit(
                    "update-status",
                    UpdateStatusPayload {
                        status: "up-to-date".to_string(),
                        version: String::new(),
                        message: format!(
                            "Ricardinho Speak já está na versão mais recente (v{}).",
                            env!("CARGO_PKG_VERSION")
                        ),
                        percent: 0,
                    },
                );
            }
            Ok("up-to-date".to_string())
        }
        Err(err) => {
            let err_msg = format!("Falha ao verificar atualizações: {}", err);
            if !silent_when_latest {
                let _ = app.emit(
                    "update-status",
                    UpdateStatusPayload {
                        status: "error".to_string(),
                        version: String::new(),
                        message: err_msg.clone(),
                        percent: 0,
                    },
                );
            }
            Err(err_msg)
        }
    }
}

#[tauri::command]
async fn check_for_updates(app: AppHandle, silent: Option<bool>) -> Result<String, String> {
    run_auto_update(app, silent.unwrap_or(false)).await
}

#[tauri::command]
async fn list_capture_sources() -> Result<Vec<CaptureSourceInfo>, String> {
    tauri::async_runtime::spawn_blocking(native_capture::list_sources_blocking)
        .await
        .map_err(|e| format!("Falha ao listar telas e aplicativos: {}", e))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn start_native_screen_capture(
    app: AppHandle,
    capture_state: State<'_, NativeCaptureState>,
    kind: String,
    source_id: u32,
    width: u32,
    height: u32,
    fps: u32,
    capture_audio: bool,
    target_pid: u32,
    on_video: Channel<InvokeResponseBody>,
    on_audio: Channel<InvokeResponseBody>,
) -> Result<CaptureStartResult, String> {
    native_capture::start_capture_session(
        app,
        &capture_state,
        kind,
        source_id,
        width,
        height,
        fps,
        capture_audio,
        target_pid,
        on_video,
        on_audio,
    )
}

#[tauri::command]
fn update_native_screen_capture(
    capture_state: State<'_, NativeCaptureState>,
    width: u32,
    height: u32,
    fps: u32,
) -> bool {
    capture_state.update_quality(width, height, fps)
}

#[tauri::command]
fn stop_native_screen_capture(capture_state: State<'_, NativeCaptureState>) {
    capture_state.stop_active();
}

#[cfg(target_os = "windows")]
fn cleanup_legacy_open_speak_install() {
    if is_running_in_msix_package() {
        return;
    }
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::Command;

    std::thread::spawn(|| {
        // Pequeno atraso para garantir que qualquer processo antigo já finalizou após a atualização
        std::thread::sleep(Duration::from_millis(800));

        let cur_exe = std::env::current_exe().ok();
        let mut cleaned_any = false;

        if let Ok(appdata) = std::env::var("APPDATA") {
            let sm_programs = PathBuf::from(&appdata)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            let old_lnk = sm_programs.join("Open Speak.lnk");
            if old_lnk.exists() && std::fs::remove_file(&old_lnk).is_ok() {
                cleaned_any = true;
            }
            let old_dir = sm_programs.join("Open Speak");
            if old_dir.exists() && std::fs::remove_dir_all(&old_dir).is_ok() {
                cleaned_any = true;
            }
        }

        if let Ok(profile) = std::env::var("USERPROFILE") {
            let desktop_lnk = PathBuf::from(&profile).join("Desktop").join("Open Speak.lnk");
            if desktop_lnk.exists() && std::fs::remove_file(&desktop_lnk).is_ok() {
                cleaned_any = true;
            }
        }

        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let old_install = PathBuf::from(&local_app).join("Open Speak");
            let running_inside_old = cur_exe
                .as_ref()
                .map(|p| p.starts_with(&old_install))
                .unwrap_or(false);
            if !running_inside_old && old_install.exists() {
                if std::fs::remove_dir_all(&old_install).is_ok() {
                    cleaned_any = true;
                }
            }
        }

        let mut shortcut_repaired = false;
        if let (Some(exe_path), Ok(appdata)) = (&cur_exe, std::env::var("APPDATA")) {
            let exe_lower = exe_path.to_string_lossy().to_lowercase();
            let is_dev_build =
                exe_lower.contains(r"\target\debug\") || exe_lower.contains(r"\target\release\");
            if !is_dev_build {
                let sm_programs = PathBuf::from(&appdata)
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs");
                let sm_lnk = sm_programs.join("Ricardinho Speak.lnk");
                if !sm_lnk.exists() {
                    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                    let exe_str = exe_path.to_string_lossy().replace('\'', "''");
                    let work_str = exe_path
                        .parent()
                        .map(|p| p.to_string_lossy().replace('\'', "''"))
                        .unwrap_or_default();
                    let sm_str = sm_lnk.to_string_lossy().replace('\'', "''");
                    let ps_script = format!(
                        "$ws = New-Object -ComObject WScript.Shell; \
                         $s = $ws.CreateShortcut('{sm}'); \
                         $s.TargetPath = '{exe}'; \
                         $s.WorkingDirectory = '{work}'; \
                         $s.IconLocation = '{exe},0'; \
                         $s.Description = 'Ricardinho Speak'; \
                         $s.Save(); \
                         $desk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Ricardinho Speak.lnk'; \
                         if (-not (Test-Path $desk)) {{ \
                           $d = $ws.CreateShortcut($desk); \
                           $d.TargetPath = '{exe}'; \
                           $d.WorkingDirectory = '{work}'; \
                           $d.IconLocation = '{exe},0'; \
                           $d.Description = 'Ricardinho Speak'; \
                           $d.Save(); \
                         }}",
                        sm = sm_str,
                        exe = exe_str,
                        work = work_str
                    );
                    if let Ok(out) = Command::new("powershell")
                        .args([
                            "-NoProfile",
                            "-NonInteractive",
                            "-WindowStyle",
                            "Hidden",
                            "-Command",
                            &ps_script,
                        ])
                        .creation_flags(CREATE_NO_WINDOW)
                        .output()
                    {
                        if out.status.success() {
                            shortcut_repaired = true;
                        }
                    }
                }
            }
        }

        if cleaned_any || shortcut_repaired {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            if cleaned_any {
                let _ = Command::new("reg")
                    .args([
                        "delete",
                        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Open Speak",
                        "/f",
                    ])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
                let _ = Command::new("reg")
                    .args(["delete", r"HKCU\Software\Open Speak", "/f"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
            }

            unsafe {
                // SHCNE_ASSOCCHANGED (0x08000000) força atualização do cache de ícones e busca do Windows
                SHChangeNotify(0x0800_0000, 0, std::ptr::null(), std::ptr::null());
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn cleanup_legacy_open_speak_install() {}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn graceful_exit(app: &AppHandle) {
    if let Some(cap) = app.try_state::<NativeCaptureState>() {
        cap.stop_active();
    }
    let app_handle = app.clone();
    // Emite ANTES de ocultar a janela para evitar throttling do WebView2 durante o envio do fechamento de sessão
    let _ = app_handle.emit("app-closing", ());
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(450));
        app_handle.exit(0);
    });
}

#[tauri::command]
fn exit_app(app: AppHandle) {
    graceful_exit(&app);
}

#[tauri::command]
fn confirm_exit(app: AppHandle) {
    app.exit(0);
}

fn main() {
    let initial_args: Vec<String> = std::env::args().collect();
    let initial_deep_link = extract_deep_link(&initial_args);
    let mouse_shortcuts = Arc::new(Mutex::new(MouseShortcutConfig::default()));

    tauri::Builder::default()
        .manage(PendingDeepLink(Mutex::new(initial_deep_link)))
        .manage(MouseShortcutsState(Arc::clone(&mouse_shortcuts)))
        .manage(CpuMonitorState(Mutex::new(TelemetryMonitor::default())))
        .manage(NativeCaptureState::default())
        // Instância única + deep-link openspeak:// quando o app já está aberto
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(url) = extract_deep_link(&args) {
                if let Some(pending) = app.try_state::<PendingDeepLink>() {
                    if let Ok(mut guard) = pending.0.lock() {
                        *guard = Some(url.clone());
                    }
                }
                let _ = app.emit("deep-link", url);
            }
            show_main_window(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            set_global_shortcuts,
            get_system_telemetry,
            check_for_updates,
            is_store_package,
            exit_app,
            confirm_exit,
            take_pending_deep_link,
            list_capture_sources,
            start_native_screen_capture,
            update_native_screen_capture,
            stop_native_screen_capture
        ])
        .setup(move |app| {
            cleanup_legacy_open_speak_install();
            start_mouse_shortcut_watcher(app.handle().clone(), Arc::clone(&mouse_shortcuts));
            let show_item = MenuItem::with_id(app, "show", "Abrir Ricardinho Speak", true, None::<&str>)?;
            let mute_item = MenuItem::with_id(app, "mute", "Mutar / Desmutar Microfone", true, None::<&str>)?;
            let deafen_item = MenuItem::with_id(app, "deafen", "Silenciar / Ativar Áudio", true, None::<&str>)?;
            let update_item = MenuItem::with_id(app, "check-update", "Verificar Atualizações", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Sair do Ricardinho Speak", true, None::<&str>)?;

            let store_mode = is_running_in_msix_package();
            let menu = if store_mode {
                Menu::with_items(app, &[&show_item, &mute_item, &deafen_item, &sep, &quit_item])?
            } else {
                Menu::with_items(
                    app,
                    &[&show_item, &mute_item, &deafen_item, &update_item, &sep, &quit_item],
                )?
            };

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("Ricardinho Speak")
                .show_menu_on_left_click(false)
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "show" => show_main_window(app_handle),
                    "mute" => {
                        let _ = app_handle.emit("tray-toggle-mute", ());
                    }
                    "deafen" => {
                        let _ = app_handle.emit("tray-toggle-deafen", ());
                    }
                    "check-update" => {
                        let handle = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = run_auto_update(handle, false).await;
                        });
                    }
                    "quit" => {
                        graceful_exit(app_handle);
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
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }

            tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                // Clicar no X desconecta da sala e fecha o aplicativo por completo
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    graceful_exit(window.app_handle());
                }
                // Clicar em Minimizar (_) oculta a janela e envia direto para os ícones ocultos (bandeja), mantendo a call ativa
                WindowEvent::Resized(size) => {
                    if size.width == 0 && size.height == 0 && window.is_minimized().unwrap_or(false) {
                        let _ = window.hide();
                    }
                }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("Erro ao iniciar Ricardinho Speak Desktop");
}
