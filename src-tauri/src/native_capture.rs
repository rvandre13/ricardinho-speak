use serde::Serialize;
#[cfg(target_os = "windows")]
use std::collections::{HashMap, HashSet};
#[cfg(target_os = "windows")]
use std::ffi::c_void;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    AppHandle,
};
#[cfg(target_os = "windows")]
use tauri::Emitter;

#[derive(Clone, Serialize)]
pub struct CaptureStartResult {
    pub audio_mode: String, // "app_isolated" | "system_exclude_call" | "none"
    pub audio_label: String,
    pub target_pid: u32,
    pub excluded_pid: u32,
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct NtUnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *const u16,
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct NtSystemProcessInformation {
    next_entry_offset: u32,
    number_of_threads: u32,
    working_set_private_size: i64,
    hard_fault_count: u32,
    number_of_threads_high_watermark: u32,
    cycle_time: u64,
    create_time: i64,
    user_time: i64,
    kernel_time: i64,
    image_name: NtUnicodeString,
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
#[derive(Clone)]
struct ProcEntry {
    pid: u32,
    ppid: u32,
    name: String, // lowercase (ex: "msedgewebview2.exe")
}

/// Captura snapshot leve de todos os processos do Windows (PID, PPID, nome do executável).
#[cfg(target_os = "windows")]
fn snapshot_windows_processes() -> Vec<ProcEntry> {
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
            let mut result = Vec::new();
            let buf_start = buf.as_ptr() as usize;
            let buf_end = buf_start + buf.len();
            let entry_size = std::mem::size_of::<NtSystemProcessInformation>();
            let mut offset: usize = 0;

            while offset.saturating_add(entry_size) <= buf.len() {
                let spi = unsafe {
                    std::ptr::read_unaligned(
                        buf.as_ptr().add(offset) as *const NtSystemProcessInformation
                    )
                };
                let pid = spi.unique_process_id as u32;
                let ppid = spi.inherited_from_unique_process_id as u32;

                let mut name = String::new();
                let ptr_addr = spi.image_name.buffer as usize;
                let byte_len = spi.image_name.length as usize;
                if ptr_addr >= buf_start
                    && byte_len >= 2
                    && byte_len <= 1024
                    && (ptr_addr % 2 == 0)
                    && ptr_addr
                        .checked_add(byte_len)
                        .map(|end| end <= buf_end)
                        .unwrap_or(false)
                {
                    let slice = unsafe {
                        std::slice::from_raw_parts(spi.image_name.buffer, byte_len / 2)
                    };
                    name = String::from_utf16_lossy(slice).to_lowercase();
                }

                result.push(ProcEntry { pid, ppid, name });

                let step = spi.next_entry_offset as usize;
                if step == 0 {
                    break;
                }
                match offset.checked_add(step) {
                    Some(next) if next > offset => offset = next,
                    _ => break,
                }
            }
            return result;
        }
        buf_len = (buf_len * 2).max((ret_len as usize).saturating_add(65536));
    }
    Vec::new()
}

/// Coleta todos os PIDs da árvore do próprio Ricardinho Speak (host + WebView2 Browser + AudioService).
#[cfg(target_os = "windows")]
fn collect_descendant_pids(procs: &[ProcEntry], root_pid: u32) -> HashSet<u32> {
    let mut tree = HashSet::new();
    tree.insert(root_pid);
    loop {
        let mut added = false;
        for p in procs {
            if tree.contains(&p.ppid) && !tree.contains(&p.pid) {
                tree.insert(p.pid);
                added = true;
            }
        }
        if !added {
            break;
        }
    }
    tree
}

/// Consulta as sessões de áudio reais do Windows (IAudioSessionManager2) para descobrir qual PID
/// da nossa árvore (ex: msedgewebview2.exe AudioService) está reproduzindo o áudio da call agora.
/// Retorna `(pid, is_active_session)`.
#[cfg(target_os = "windows")]
fn find_self_audio_session_pid(self_tree: &HashSet<u32>) -> Option<(u32, bool)> {
    use wasapi::{initialize_mta, DeviceEnumerator, Direction, SessionState};

    let _ = initialize_mta();
    let enumerator = DeviceEnumerator::new().ok()?;
    let mut inactive_match: Option<u32> = None;

    let mut check_device = |device: wasapi::Device| -> Option<u32> {
        let mgr = device.get_iaudiosessionmanager().ok()?;
        let sess_enum = mgr.get_audiosessionenumerator().ok()?;
        let count = sess_enum.get_count().unwrap_or(0);
        for idx in 0..count {
            let Ok(ctrl) = sess_enum.get_session(idx) else {
                continue;
            };
            let Ok(spid) = ctrl.get_process_id() else {
                continue;
            };
            if spid == 0 || !self_tree.contains(&spid) {
                continue;
            }
            if let Ok(SessionState::Active) = ctrl.get_state() {
                return Some(spid);
            }
            if inactive_match.is_none() {
                inactive_match = Some(spid);
            }
        }
        None
    };

    if let Ok(default_dev) = enumerator.get_default_device(Direction::Render) {
        if let Some(active_pid) = check_device(default_dev) {
            return Some((active_pid, true));
        }
    }

    if let Ok(collection) = enumerator.get_device_collection(Direction::Render) {
        let dev_count = collection.get_nbr_devices().unwrap_or(0);
        for d_idx in 0..dev_count {
            if let Ok(dev) = collection.get_device_at_index(d_idx) {
                if let Some(active_pid) = check_device(dev) {
                    return Some((active_pid, true));
                }
            }
        }
    }

    inactive_match.map(|pid| (pid, false))
}

/// Resolve o melhor PID para EXCLUIR no WASAPI Process Loopback (Tela Inteira):
/// 1) PID exato da sessão de áudio ativa/inativa do nosso WebView2 (AudioService);
/// 2) PID do processo msedgewebview2.exe pai (filho direto do Ricardinho Speak);
/// 3) Fallback: PID do próprio open-speak-desktop.exe.
#[cfg(target_os = "windows")]
fn resolve_self_audio_exclude_pid(procs: &[ProcEntry]) -> (u32, bool) {
    let self_pid = std::process::id();
    let self_tree = collect_descendant_pids(procs, self_pid);

    if let Some((session_pid, is_active)) = find_self_audio_session_pid(&self_tree) {
        return (session_pid, is_active);
    }

    // Sem sessão WASAPI ainda: aponta diretamente para o processo-raiz do WebView2
    // (pai imediato do AudioService) em vez do host Rust que não reproduz áudio.
    if let Some(wv_browser) = procs
        .iter()
        .find(|p| p.ppid == self_pid && p.name == "msedgewebview2.exe")
    {
        return (wv_browser.pid, false);
    }

    (self_pid, false)
}

/// Para apps multi-processo (Chrome, Edge, Electron, jogos com subprocessos), sobe na cadeia de
/// pais enquanto o executável tiver o MESMO nome (parando antes de explorer.exe/steam.exe),
/// garantindo que INCLUDE_TARGET_PROCESS_TREE alcance o AudioService do aplicativo escolhido.
#[cfg(target_os = "windows")]
fn resolve_window_root_pid(procs: &[ProcEntry], win_pid: u32) -> u32 {
    if win_pid == 0 {
        return 0;
    }
    let by_pid: HashMap<u32, &ProcEntry> = procs.iter().map(|p| (p.pid, p)).collect();
    let Some(start) = by_pid.get(&win_pid) else {
        return win_pid;
    };
    let target_name = start.name.as_str();
    if target_name.is_empty() {
        return win_pid;
    }
    let mut cur = win_pid;
    for _ in 0..8 {
        let Some(entry) = by_pid.get(&cur) else {
            break;
        };
        if entry.ppid == 0 || entry.ppid == cur {
            break;
        }
        match by_pid.get(&entry.ppid) {
            Some(parent) if parent.name == target_name => cur = parent.pid,
            _ => break,
        }
    }
    cur
}

#[derive(Clone, Serialize)]
pub struct CaptureSourceInfo {
    pub id: u32,
    pub kind: String, // "monitor" | "window"
    pub title: String,
    pub app_name: String,
    pub pid: u32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
    pub thumbnail: String, // data:image/jpeg;base64,...
}

#[derive(Clone, Copy)]
pub struct CaptureQualityConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

pub struct ActiveCaptureSession {
    pub video_stop: Arc<AtomicBool>,
    pub audio_stop: Arc<AtomicBool>,
    pub quality: Arc<Mutex<CaptureQualityConfig>>,
    pub video_thread: Option<std::thread::JoinHandle<()>>,
    pub audio_thread: Option<std::thread::JoinHandle<()>>,
}

#[derive(Default)]
pub struct NativeCaptureState(pub Mutex<Option<ActiveCaptureSession>>);

impl NativeCaptureState {
    pub fn stop_active(&self) {
        let old_session = if let Ok(mut guard) = self.0.lock() {
            guard.take()
        } else {
            None
        };
        if let Some(mut session) = old_session {
            session.video_stop.store(true, Ordering::Relaxed);
            session.audio_stop.store(true, Ordering::Relaxed);
            if let Some(handle) = session.video_thread.take() {
                let _ = handle.join();
            }
            if let Some(handle) = session.audio_thread.take() {
                let _ = handle.join();
            }
        }
    }

    pub fn update_quality(&self, width: u32, height: u32, fps: u32) -> bool {
        if let Ok(guard) = self.0.lock() {
            if let Some(session) = guard.as_ref() {
                if let Ok(mut q) = session.quality.lock() {
                    q.width = width.clamp(320, 1920);
                    q.height = height.clamp(180, 1080);
                    q.fps = fps.clamp(5, 60);
                    return true;
                }
            }
        }
        false
    }
}

/// Redimensionamento rápido RGBA mantendo a proporção dentro de (max_w, max_h),
/// garantindo dimensões pares (exigência ideal de encoders H.264/VP9).
#[cfg(target_os = "windows")]
fn resize_rgba_fit_into(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    max_w: u32,
    max_h: u32,
    dst: &mut Vec<u8>,
) -> (u32, u32) {
    if src_w == 0 || src_h == 0 || src.len() < (src_w as usize * src_h as usize * 4) {
        dst.clear();
        return (0, 0);
    }

    let scale = (max_w as f64 / src_w as f64)
        .min(max_h as f64 / src_h as f64)
        .min(1.0);

    let mut dst_w = ((src_w as f64 * scale).round() as u32).max(2);
    let mut dst_h = ((src_h as f64 * scale).round() as u32).max(2);
    dst_w &= !1;
    dst_h &= !1;
    if dst_w < 2 {
        dst_w = 2;
    }
    if dst_h < 2 {
        dst_h = 2;
    }

    if dst_w == src_w && dst_h == src_h {
        let len = (src_w as usize) * (src_h as usize) * 4;
        dst.clear();
        dst.extend_from_slice(&src[..len]);
        return (src_w, src_h);
    }

    let needed = (dst_w as usize) * (dst_h as usize) * 4;
    dst.resize(needed, 0);
    let x_ratio = ((src_w as u64) << 16) / (dst_w as u64);
    let y_ratio = ((src_h as u64) << 16) / (dst_h as u64);
    let src_stride = (src_w as usize) * 4;
    let dst_stride = (dst_w as usize) * 4;

    for y in 0..(dst_h as usize) {
        let sy = (((y as u64) * y_ratio) >> 16).min((src_h - 1) as u64) as usize;
        let src_row = sy * src_stride;
        let dst_row = y * dst_stride;
        for x in 0..(dst_w as usize) {
            let sx = (((x as u64) * x_ratio) >> 16).min((src_w - 1) as u64) as usize;
            let si = src_row + sx * 4;
            let di = dst_row + x * 4;
            dst[di] = src[si];
            dst[di + 1] = src[si + 1];
            dst[di + 2] = src[si + 2];
            dst[di + 3] = 255;
        }
    }

    (dst_w, dst_h)
}

#[cfg(target_os = "windows")]
fn resize_rgba_fit(src: &[u8], src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (Vec<u8>, u32, u32) {
    let mut dst = Vec::new();
    let (w, h) = resize_rgba_fit_into(src, src_w, src_h, max_w, max_h, &mut dst);
    (dst, w, h)
}

#[cfg(target_os = "windows")]
fn encode_rgba_jpeg_into(
    rgba: &[u8],
    width: u32,
    height: u32,
    quality: u8,
    out: &mut Vec<u8>,
) -> Result<(), String> {
    if width == 0 || height == 0 || width > u16::MAX as u32 || height > u16::MAX as u32 {
        return Err("Dimensões inválidas para codificação JPEG.".to_string());
    }
    out.clear();
    let encoder = jpeg_encoder::Encoder::new(out, quality);
    encoder
        .encode(rgba, width as u16, height as u16, jpeg_encoder::ColorType::Rgba)
        .map_err(|e| format!("Falha ao codificar JPEG: {:?}", e))?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn encode_rgba_jpeg(rgba: &[u8], width: u32, height: u32, quality: u8) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(64 * 1024);
    encode_rgba_jpeg_into(rgba, width, height, quality, &mut out)?;
    Ok(out)
}

#[cfg(target_os = "windows")]
fn make_thumbnail_data_url(rgba: &[u8], w: u32, h: u32) -> String {
    use base64::Engine as _;
    let (thumb, tw, th) = resize_rgba_fit(rgba, w, h, 320, 180);
    if thumb.is_empty() {
        return String::new();
    }
    match encode_rgba_jpeg(&thumb, tw, th, 70) {
        Ok(jpg) => format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(jpg)
        ),
        Err(_) => String::new(),
    }
}

#[cfg(target_os = "windows")]
pub fn list_sources_blocking() -> Result<Vec<CaptureSourceInfo>, String> {
    use xcap::{Monitor, Window};

    let mut results: Vec<CaptureSourceInfo> = Vec::new();
    let self_pid = std::process::id();
    let procs = snapshot_windows_processes();
    let self_tree = collect_descendant_pids(&procs, self_pid);

    if let Ok(monitors) = Monitor::all() {
        for (idx, mon) in monitors.into_iter().enumerate() {
            let id = mon.id().unwrap_or(idx as u32);
            let width = mon.width().unwrap_or(1920);
            let height = mon.height().unwrap_or(1080);
            let is_primary = mon.is_primary().unwrap_or(idx == 0);
            let friendly = mon
                .friendly_name()
                .ok()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| mon.name().ok().filter(|s| !s.trim().is_empty()))
                .unwrap_or_else(|| format!("Monitor {}", idx + 1));

            let title = if is_primary {
                format!("Tela {} (Principal)", idx + 1)
            } else {
                format!("Tela {}", idx + 1)
            };

            let thumbnail = match mon.capture_image() {
                Ok(img) => make_thumbnail_data_url(img.as_raw(), img.width(), img.height()),
                Err(_) => String::new(),
            };

            results.push(CaptureSourceInfo {
                id,
                kind: "monitor".to_string(),
                title,
                app_name: format!("{} ({}×{})", friendly, width, height),
                pid: 0,
                width,
                height,
                is_primary,
                thumbnail,
            });
        }
    }

    if let Ok(windows) = Window::all() {
        for win in windows {
            if win.is_minimized().unwrap_or(false) {
                continue;
            }
            let pid = win.pid().unwrap_or(0);
            if pid == 0 || self_tree.contains(&pid) {
                continue;
            }
            let title = win.title().unwrap_or_default().trim().to_string();
            if title.is_empty() {
                continue;
            }
            let lower_title = title.to_lowercase();
            if lower_title == "program manager"
                || lower_title == "windows input experience"
                || lower_title == "microsoft text input application"
                || lower_title == "settings"
                || lower_title == "ricardinho speak"
            {
                continue;
            }
            let width = win.width().unwrap_or(0);
            let height = win.height().unwrap_or(0);
            if width < 160 || height < 100 {
                continue;
            }
            let id = match win.id() {
                Ok(v) => v,
                Err(_) => continue,
            };
            let app_name = win.app_name().unwrap_or_default().trim().to_string();

            let thumbnail = match win.capture_image() {
                Ok(img) => make_thumbnail_data_url(img.as_raw(), img.width(), img.height()),
                Err(_) => String::new(),
            };
            if thumbnail.is_empty() {
                continue;
            }

            results.push(CaptureSourceInfo {
                id,
                kind: "window".to_string(),
                title,
                app_name: if app_name.is_empty() {
                    format!("{}×{}", width, height)
                } else {
                    app_name
                },
                pid,
                width,
                height,
                is_primary: false,
                thumbnail,
            });
        }
    }

    Ok(results)
}

#[cfg(not(target_os = "windows"))]
pub fn list_sources_blocking() -> Result<Vec<CaptureSourceInfo>, String> {
    Ok(Vec::new())
}

#[cfg(target_os = "windows")]
fn init_process_loopback_pipeline(
    pid: u32,
    include_tree: bool,
) -> Result<(wasapi::AudioClient, wasapi::Handle, wasapi::AudioCaptureClient), String> {
    use wasapi::{AudioClient, Direction, SampleType, StreamMode, WaveFormat};

    let mut audio_client = AudioClient::new_application_loopback_client(pid, include_tree)
        .map_err(|e| format!("{:?}", e))?;

    let desired_format = WaveFormat::new(32, 32, SampleType::Float, 48_000, 2, None);
    let stream_mode = StreamMode::EventsShared {
        autoconvert: true,
        buffer_duration_hns: 0,
    };

    audio_client
        .initialize_client(&desired_format, Direction::Capture, stream_mode, None)
        .map_err(|e| format!("{:?}", e))?;

    let event_handle = audio_client
        .set_get_eventhandle()
        .map_err(|e| format!("{:?}", e))?;

    let capture_client = audio_client
        .get_audiocaptureclient()
        .map_err(|e| format!("{:?}", e))?;

    audio_client
        .start_stream()
        .map_err(|e| format!("{:?}", e))?;

    Ok((audio_client, event_handle, capture_client))
}

#[cfg(target_os = "windows")]
fn run_wasapi_loopback_thread(
    stop_flag: Arc<AtomicBool>,
    initial_pid: u32,
    include_tree: bool,
    initial_locked_session: bool,
    on_audio: Channel<InvokeResponseBody>,
) {
    use std::time::{Duration, Instant};
    use wasapi::initialize_mta;

    let _ = initialize_mta();

    let mut current_pid = initial_pid;
    let mut current_include = include_tree;
    let mut locked_to_active_session = initial_locked_session;

    let (mut audio_client, mut event_handle, mut capture_client) =
        match init_process_loopback_pipeline(current_pid, current_include) {
            Ok(parts) => parts,
            Err(_) => {
                // Fallback seguro: se captura isolada de janela falhar (ex: app elevado/protegido),
                // exclui o PID exato do AudioService do WebView2 para nunca vazar a call.
                if current_include {
                    let procs = snapshot_windows_processes();
                    let (exclude_pid, is_active) = resolve_self_audio_exclude_pid(&procs);
                    current_pid = exclude_pid;
                    current_include = false;
                    locked_to_active_session = is_active;
                    match init_process_loopback_pipeline(current_pid, false) {
                        Ok(parts) => parts,
                        Err(_) => return,
                    }
                } else {
                    return;
                }
            }
        };

    let block_align: usize = 2 * 4; // stereo * f32 (8 bytes por frame)
    let mut raw_buf = vec![0u8; 4096 * block_align];
    let mut last_recheck = Instant::now();
    let mut recheck_interval_ms: u64 = 1500;

    while !stop_flag.load(Ordering::Relaxed) {
        // Se estamos em modo "excluir call" (Tela Inteira) e o AudioService do WebView2 ainda não tinha
        // sessão ativa quando a live começou, monitora com backoff exponencial (1.5s -> 10s) até travar no PID exato.
        if !current_include
            && !locked_to_active_session
            && last_recheck.elapsed() >= Duration::from_millis(recheck_interval_ms)
        {
            last_recheck = Instant::now();
            recheck_interval_ms = (recheck_interval_ms * 2).min(10_000);
            let procs = snapshot_windows_processes();
            let self_tree = collect_descendant_pids(&procs, std::process::id());
            if let Some((active_pid, true)) = find_self_audio_session_pid(&self_tree) {
                if active_pid != current_pid {
                    if let Ok((new_client, new_ev, new_cap)) =
                        init_process_loopback_pipeline(active_pid, false)
                    {
                        let _ = audio_client.stop_stream();
                        audio_client = new_client;
                        event_handle = new_ev;
                        capture_client = new_cap;
                        current_pid = active_pid;
                    }
                }
                locked_to_active_session = true;
            }
        }

        let _ = event_handle.wait_for_event(50);
        if stop_flag.load(Ordering::Relaxed) {
            break;
        }
        loop {
            let next_frames = match capture_client.get_next_packet_size() {
                Ok(Some(n)) if n > 0 => n as usize,
                _ => break,
            };
            let needed_bytes = next_frames.saturating_mul(block_align);
            if needed_bytes == 0 {
                break;
            }
            if raw_buf.len() < needed_bytes {
                raw_buf.resize(needed_bytes, 0);
            }
            match capture_client.read_from_device(&mut raw_buf) {
                Ok((frames_read, info)) => {
                    if frames_read == 0 {
                        break;
                    }
                    let byte_count = (frames_read as usize) * block_align;
                    if byte_count > raw_buf.len() {
                        break;
                    }
                    let payload = if info.flags.silent {
                        vec![0u8; byte_count]
                    } else {
                        raw_buf[..byte_count].to_vec()
                    };
                    if on_audio.send(InvokeResponseBody::Raw(payload)).is_err() {
                        stop_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }

    let _ = audio_client.stop_stream();
}

#[cfg(target_os = "windows")]
fn run_video_capture_thread(
    app: AppHandle,
    stop_flag: Arc<AtomicBool>,
    quality: Arc<Mutex<CaptureQualityConfig>>,
    kind: String,
    source_id: u32,
    on_video: Channel<InvokeResponseBody>,
) {
    use std::time::{Duration, Instant};
    use xcap::{Monitor, Window};

    let mut rgba_buf: Vec<u8> = Vec::new();
    let mut jpg_buf: Vec<u8> = Vec::with_capacity(96 * 1024);

    // Para monitores, tenta primeiro o VideoRecorder (Windows Graphics Capture acelerado por GPU)
    if kind == "monitor" {
        if let Ok(monitors) = Monitor::all() {
            if let Some(mon) = monitors.into_iter().find(|m| m.id().ok() == Some(source_id)) {
                if let Ok((recorder, rx)) = mon.video_recorder() {
                    if recorder.start().is_ok() {
                        let mut last_sent = Instant::now() - Duration::from_secs(1);
                        while !stop_flag.load(Ordering::Relaxed) {
                            let cfg = quality
                                .lock()
                                .map(|g| *g)
                                .unwrap_or(CaptureQualityConfig {
                                    width: 1280,
                                    height: 720,
                                    fps: 30,
                                });
                            let min_interval = Duration::from_micros((1_000_000 / cfg.fps.max(5)) as u64);

                            match rx.recv_timeout(Duration::from_millis(80)) {
                                Ok(mut frame) => {
                                    // Drena frames mais antigos para manter latência zero
                                    while let Ok(newer) = rx.try_recv() {
                                        frame = newer;
                                    }
                                    let now = Instant::now();
                                    if now.duration_since(last_sent) < min_interval {
                                        continue;
                                    }
                                    last_sent = now;

                                    if frame.raw.is_empty() || frame.width == 0 || frame.height == 0 {
                                        continue;
                                    }
                                    let (rw, rh) = resize_rgba_fit_into(
                                        &frame.raw,
                                        frame.width,
                                        frame.height,
                                        cfg.width,
                                        cfg.height,
                                        &mut rgba_buf,
                                    );
                                    if rgba_buf.is_empty() {
                                        continue;
                                    }
                                    let jpg_q = if cfg.width >= 1920 { 76 } else { 82 };
                                    if encode_rgba_jpeg_into(&rgba_buf, rw, rh, jpg_q, &mut jpg_buf).is_ok() {
                                        if on_video.send(InvokeResponseBody::Raw(jpg_buf.clone())).is_err() {
                                            stop_flag.store(true, Ordering::Relaxed);
                                            break;
                                        }
                                    }
                                }
                                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        }
                        let _ = recorder.stop();
                        return;
                    }
                }
            }
        }
    }

    // Fallback para monitores ou captura direta de Janela / Aplicativo específico
    let mut cached_window: Option<Window> = None;
    let mut cached_monitor: Option<Monitor> = None;
    let mut fail_streak: u32 = 0;
    let mut missing_since: Option<Instant> = None;

    while !stop_flag.load(Ordering::Relaxed) {
        let frame_start = Instant::now();
        let cfg = quality
            .lock()
            .map(|g| *g)
            .unwrap_or(CaptureQualityConfig {
                width: 1280,
                height: 720,
                fps: 30,
            });
        let frame_budget = Duration::from_micros((1_000_000 / cfg.fps.max(5)) as u64);

        let captured = if kind == "monitor" {
            if cached_monitor.is_none() {
                cached_monitor = Monitor::all()
                    .ok()
                    .and_then(|list| list.into_iter().find(|m| m.id().ok() == Some(source_id)));
            }
            cached_monitor.as_ref().and_then(|m| m.capture_image().ok())
        } else {
            if cached_window.is_none() {
                cached_window = Window::all()
                    .ok()
                    .and_then(|list| list.into_iter().find(|w| w.id().ok() == Some(source_id)));
            }
            cached_window.as_ref().and_then(|w| w.capture_image().ok())
        };

        if let Some(img) = captured {
            fail_streak = 0;
            missing_since = None;
            let (rw, rh) = resize_rgba_fit_into(
                img.as_raw(),
                img.width(),
                img.height(),
                cfg.width,
                cfg.height,
                &mut rgba_buf,
            );
            if !rgba_buf.is_empty() {
                let jpg_q = if cfg.width >= 1920 { 76 } else { 82 };
                if encode_rgba_jpeg_into(&rgba_buf, rw, rh, jpg_q, &mut jpg_buf).is_ok() {
                    if on_video.send(InvokeResponseBody::Raw(jpg_buf.clone())).is_err() {
                        stop_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }
        } else {
            fail_streak += 1;
            if fail_streak >= 10 {
                cached_window = None;
                cached_monitor = None;
                fail_streak = 0;
                // Se a janela compartilhada realmente não existe mais no Windows por >2.5s, encerra a live limpamente
                if kind == "window" {
                    let still_exists = Window::all()
                        .ok()
                        .map(|list| list.into_iter().any(|w| w.id().ok() == Some(source_id)))
                        .unwrap_or(true);
                    if !still_exists {
                        let started = *missing_since.get_or_insert_with(Instant::now);
                        if started.elapsed() >= Duration::from_millis(2500) {
                            let _ = app.emit("native-capture-ended", "window-closed");
                            break;
                        }
                    } else {
                        missing_since = None;
                    }
                }
            }
        }

        let elapsed = frame_start.elapsed();
        if elapsed < frame_budget {
            std::thread::sleep(frame_budget - elapsed);
        }
    }
}

#[cfg(target_os = "windows")]
#[allow(clippy::too_many_arguments)]
pub fn start_capture_session(
    app: AppHandle,
    state: &NativeCaptureState,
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
    state.stop_active();

    let video_stop = Arc::new(AtomicBool::new(false));
    let audio_stop = Arc::new(AtomicBool::new(false));
    let quality = Arc::new(Mutex::new(CaptureQualityConfig {
        width: width.clamp(320, 1920),
        height: height.clamp(180, 1080),
        fps: fps.clamp(5, 60),
    }));

    let video_stop_clone = Arc::clone(&video_stop);
    let video_quality = Arc::clone(&quality);
    let kind_for_video = kind.clone();
    let video_handle = std::thread::spawn(move || {
        run_video_capture_thread(
            app,
            video_stop_clone,
            video_quality,
            kind_for_video,
            source_id,
            on_video,
        );
    });

    if !capture_audio {
        if let Ok(mut guard) = state.0.lock() {
            *guard = Some(ActiveCaptureSession {
                video_stop,
                audio_stop,
                quality,
                video_thread: Some(video_handle),
                audio_thread: None,
            });
        }
        return Ok(CaptureStartResult {
            audio_mode: "none".to_string(),
            audio_label: "Sem áudio".to_string(),
            target_pid: 0,
            excluded_pid: 0,
        });
    }

    let procs = snapshot_windows_processes();
    let self_tree = collect_descendant_pids(&procs, std::process::id());
    let audio_stop_clone = Arc::clone(&audio_stop);

    let (audio_handle, result) = if kind == "window" && target_pid > 0 && !self_tree.contains(&target_pid) {
        let root_pid = resolve_window_root_pid(&procs, target_pid);
        let handle = std::thread::spawn(move || {
            run_wasapi_loopback_thread(audio_stop_clone, root_pid, true, true, on_audio);
        });
        (
            handle,
            CaptureStartResult {
                audio_mode: "app_isolated".to_string(),
                audio_label: "Áudio isolado do app".to_string(),
                target_pid: root_pid,
                excluded_pid: 0,
            },
        )
    } else {
        // Tela inteira: exclui o PID exato do AudioService do WebView2 (detectado via IAudioSessionManager2)
        // para que as vozes da call do Ricardinho Speak nunca entrem na transmissão.
        let (exclude_pid, locked_active) = resolve_self_audio_exclude_pid(&procs);
        let handle = std::thread::spawn(move || {
            run_wasapi_loopback_thread(audio_stop_clone, exclude_pid, false, locked_active, on_audio);
        });
        (
            handle,
            CaptureStartResult {
                audio_mode: "system_exclude_call".to_string(),
                audio_label: "Áudio do PC (call excluída)".to_string(),
                target_pid: 0,
                excluded_pid: exclude_pid,
            },
        )
    };

    if let Ok(mut guard) = state.0.lock() {
        *guard = Some(ActiveCaptureSession {
            video_stop,
            audio_stop,
            quality,
            video_thread: Some(video_handle),
            audio_thread: Some(audio_handle),
        });
    }

    Ok(result)
}

#[cfg(not(target_os = "windows"))]
#[allow(clippy::too_many_arguments)]
pub fn start_capture_session(
    _app: AppHandle,
    _state: &NativeCaptureState,
    _kind: String,
    _source_id: u32,
    _width: u32,
    _height: u32,
    _fps: u32,
    _capture_audio: bool,
    _target_pid: u32,
    _on_video: Channel<InvokeResponseBody>,
    _on_audio: Channel<InvokeResponseBody>,
) -> Result<CaptureStartResult, String> {
    Err("Captura nativa disponível apenas no Windows Desktop.".to_string())
}
