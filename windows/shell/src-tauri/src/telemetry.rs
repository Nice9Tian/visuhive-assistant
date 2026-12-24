//! 钉住窗口的进程遥测：按 PID 聚合 CPU、工作集、GPU 引擎与 Core Audio 会话。
//!
//! 所有维度都显式返回 available/reason。第一次 CPU/GPU 采样没有时间差时返回 warming-up，
//! 系统不提供相应计数器或进程受保护时返回不可用，绝不把失败伪装成 0。

use std::collections::{HashMap, HashSet};
use std::mem::size_of;
use std::ptr;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use windows::core::Interface;
use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{
    eConsole, eRender, AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, MMDeviceEnumerator,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low: u32,
    high: u32,
}

impl FileTime {
    fn ticks(self) -> u64 {
        ((self.high as u64) << 32) | self.low as u64
    }
}

#[repr(C)]
#[derive(Default)]
struct ProcessMemoryCounters {
    cb: u32,
    page_fault_count: u32,
    peak_working_set_size: usize,
    working_set_size: usize,
    quota_peak_paged_pool_usage: usize,
    quota_paged_pool_usage: usize,
    quota_peak_non_paged_pool_usage: usize,
    quota_non_paged_pool_usage: usize,
    pagefile_usage: usize,
    peak_pagefile_usage: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
union PdhValueData {
    long_value: i32,
    double_value: f64,
    large_value: i64,
    ansi_string_value: *const u8,
    wide_string_value: *const u16,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct PdhValue {
    status: u32,
    data: PdhValueData,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct PdhValueItem {
    name: *mut u16,
    value: PdhValue,
}

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn CloseHandle(handle: isize) -> i32;
    fn GetProcessTimes(
        process: isize,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> i32;
    fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
    fn K32GetProcessMemoryInfo(
        process: isize,
        counters: *mut ProcessMemoryCounters,
        cb: u32,
    ) -> i32;
}

#[link(name = "pdh")]
extern "system" {
    fn PdhOpenQueryW(source: *const u16, user_data: usize, query: *mut isize) -> u32;
    fn PdhAddEnglishCounterW(
        query: isize,
        path: *const u16,
        user_data: usize,
        counter: *mut isize,
    ) -> u32;
    fn PdhCollectQueryData(query: isize) -> u32;
    fn PdhGetFormattedCounterArrayW(
        counter: isize,
        format: u32,
        buffer_size: *mut u32,
        item_count: *mut u32,
        items: *mut PdhValueItem,
    ) -> u32;
    fn PdhCloseQuery(query: isize) -> u32;
}

const PROCESS_QUERY_INFORMATION: u32 = 0x0400;
const PROCESS_VM_READ: u32 = 0x0010;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const PDH_FMT_DOUBLE: u32 = 0x0000_0200;
const PDH_MORE_DATA: u32 = 0x8000_07D2;
const PDH_VALID_DATA: u32 = 0;
const PDH_NEW_DATA: u32 = 1;

#[derive(Clone, Copy)]
struct CpuPoint {
    creation: u64,
    process: u64,
    system: u64,
}

static CPU_POINTS: OnceLock<Mutex<HashMap<u32, CpuPoint>>> = OnceLock::new();

fn system_ticks() -> Option<u64> {
    let (mut idle, mut kernel, mut user) = (
        FileTime::default(),
        FileTime::default(),
        FileTime::default(),
    );
    (unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } != 0)
        .then(|| kernel.ticks() + user.ticks())
}

fn process_sample(
    pid: u32,
    system: Option<u64>,
    previous: Option<CpuPoint>,
) -> (Value, Option<CpuPoint>) {
    let mut handle = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) };
    let memory_permitted = handle != 0;
    if handle == 0 {
        handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    }
    if handle == 0 {
        return (
            json!({
                "pid": pid,
                "alive": false,
                "cpu": {"available": false, "percent": null, "reason": "process-unavailable"},
                "memory": {"available": false, "workingSetBytes": null, "reason": "process-unavailable"},
            }),
            None,
        );
    }

    let (mut creation, mut exit, mut kernel, mut user) = (
        FileTime::default(),
        FileTime::default(),
        FileTime::default(),
        FileTime::default(),
    );
    let times_ok =
        unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) } != 0;
    let current = times_ok.then(|| CpuPoint {
        creation: creation.ticks(),
        process: kernel.ticks() + user.ticks(),
        system: system.unwrap_or(0),
    });
    let cpu = match (system, current, previous) {
        (Some(_), Some(now), Some(before))
            if now.creation == before.creation && now.system > before.system =>
        {
            json!({
                "available": true,
                "percent": (((now.process.saturating_sub(before.process)) as f64 / (now.system - before.system) as f64) * 100.0).clamp(0.0, 100.0),
                "reason": null,
            })
        }
        (Some(_), Some(_), _) => {
            json!({"available": false, "percent": null, "reason": "warming-up"})
        }
        _ => json!({"available": false, "percent": null, "reason": "process-times-unavailable"}),
    };

    let mut counters = ProcessMemoryCounters {
        cb: size_of::<ProcessMemoryCounters>() as u32,
        ..Default::default()
    };
    let memory_ok = memory_permitted
        && unsafe { K32GetProcessMemoryInfo(handle, &mut counters, counters.cb) } != 0;
    let memory = if memory_ok {
        json!({"available": true, "workingSetBytes": counters.working_set_size as u64, "reason": null})
    } else {
        json!({"available": false, "workingSetBytes": null, "reason": "process-memory-unavailable"})
    };
    unsafe { CloseHandle(handle) };
    (
        json!({"pid": pid, "alive": true, "cpu": cpu, "memory": memory}),
        current,
    )
}

struct GpuSampler {
    query: isize,
    counter: isize,
    primed: bool,
}

unsafe impl Send for GpuSampler {}

impl Drop for GpuSampler {
    fn drop(&mut self) {
        if self.query != 0 {
            unsafe { PdhCloseQuery(self.query) };
        }
    }
}

impl GpuSampler {
    fn open() -> Result<Self, String> {
        let mut query = 0;
        let open = unsafe { PdhOpenQueryW(ptr::null(), 0, &mut query) };
        if open != 0 {
            return Err(format!("pdh-open-{open:#x}"));
        }
        let path: Vec<u16> = "\\GPU Engine(*)\\Utilization Percentage\0"
            .encode_utf16()
            .collect();
        let mut counter = 0;
        let add = unsafe { PdhAddEnglishCounterW(query, path.as_ptr(), 0, &mut counter) };
        if add != 0 {
            unsafe { PdhCloseQuery(query) };
            return Err(format!("gpu-counter-unavailable-{add:#x}"));
        }
        Ok(Self {
            query,
            counter,
            primed: false,
        })
    }

    fn collect(&mut self) -> Result<Option<HashMap<u32, f64>>, String> {
        let status = unsafe { PdhCollectQueryData(self.query) };
        if status != 0 {
            return Err(format!("gpu-collect-{status:#x}"));
        }
        if !self.primed {
            self.primed = true;
            return Ok(None);
        }
        let (mut bytes, mut count) = (0u32, 0u32);
        let probe = unsafe {
            PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                ptr::null_mut(),
            )
        };
        if probe != PDH_MORE_DATA || bytes == 0 {
            return Err(format!("gpu-buffer-{probe:#x}"));
        }
        let words = (bytes as usize + size_of::<usize>() - 1) / size_of::<usize>();
        let mut buffer = vec![0usize; words];
        let read = unsafe {
            PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                buffer.as_mut_ptr().cast(),
            )
        };
        if read != 0 {
            return Err(format!("gpu-read-{read:#x}"));
        }
        let items = unsafe {
            std::slice::from_raw_parts(buffer.as_ptr().cast::<PdhValueItem>(), count as usize)
        };
        let mut values = HashMap::<u32, f64>::new();
        for item in items {
            if item.name.is_null() || !matches!(item.value.status, PDH_VALID_DATA | PDH_NEW_DATA) {
                continue;
            }
            let name = unsafe { wide_string(item.name) };
            let Some(pid) = pid_from_gpu_instance(&name) else {
                continue;
            };
            let value = unsafe { item.value.data.double_value }.clamp(0.0, 100.0);
            values
                .entry(pid)
                .and_modify(|current| *current = current.max(value))
                .or_insert(value);
        }
        Ok(Some(values))
    }
}

unsafe fn wide_string(value: *const u16) -> String {
    let mut len = 0;
    while *value.add(len) != 0 && len < 4096 {
        len += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(value, len))
}

fn pid_from_gpu_instance(name: &str) -> Option<u32> {
    let lower = name.to_ascii_lowercase();
    let tail = &lower[lower.find("pid_")? + 4..];
    let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
    (!digits.is_empty()).then(|| digits.parse().ok()).flatten()
}

static GPU: OnceLock<Mutex<Result<GpuSampler, String>>> = OnceLock::new();

fn gpu_samples() -> Result<Option<HashMap<u32, f64>>, String> {
    let sampler = GPU.get_or_init(|| Mutex::new(GpuSampler::open()));
    let mut sampler = sampler
        .lock()
        .map_err(|_| "gpu-lock-poisoned".to_string())?;
    match &mut *sampler {
        Ok(value) => value.collect(),
        Err(error) => Err(error.clone()),
    }
}

#[derive(Clone, Copy, Default)]
struct AudioSample {
    has_session: bool,
    session_active: bool,
    peak: Option<f32>,
    meter_failed: bool,
}

fn audio_samples(pids: &HashSet<u32>) -> Result<HashMap<u32, AudioSample>, String> {
    let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let should_uninitialize = initialized.is_ok();
    if initialized.is_err() && initialized != RPC_E_CHANGED_MODE {
        return Err(format!("audio-com-{:#x}", initialized.0));
    }
    let result = (|| unsafe {
        let device_enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|e| format!("audio-enumerator-{e}"))?;
        let endpoint = device_enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(|e| format!("audio-endpoint-{e}"))?;
        let manager: IAudioSessionManager2 = endpoint
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("audio-manager-{e}"))?;
        let sessions = manager
            .GetSessionEnumerator()
            .map_err(|e| format!("audio-sessions-{e}"))?;
        let mut samples = pids
            .iter()
            .map(|pid| {
                (
                    *pid,
                    AudioSample {
                        peak: Some(0.0),
                        ..Default::default()
                    },
                )
            })
            .collect::<HashMap<_, _>>();
        for index in 0..sessions
            .GetCount()
            .map_err(|e| format!("audio-count-{e}"))?
        {
            let control = match sessions.GetSession(index) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let control2: IAudioSessionControl2 = match control.cast() {
                Ok(value) => value,
                Err(_) => continue,
            };
            let Ok(pid) = control2.GetProcessId() else {
                continue;
            };
            let Some(sample) = samples.get_mut(&pid) else {
                continue;
            };
            sample.has_session = true;
            sample.session_active |= control.GetState().ok() == Some(AudioSessionStateActive);
            match control
                .cast::<IAudioMeterInformation>()
                .and_then(|meter| meter.GetPeakValue())
            {
                Ok(peak) => {
                    sample.peak = Some(sample.peak.unwrap_or(0.0).max(peak.clamp(0.0, 1.0)))
                }
                Err(_) => {
                    sample.meter_failed = true;
                    sample.peak = None;
                }
            }
        }
        Ok(samples)
    })();
    if should_uninitialize {
        unsafe { CoUninitialize() };
    }
    result
}

/// 前端每秒对当前钉住窗口的 PID 调用一次。最多接受 128 个 PID，避免扩展误用造成全机扫描。
#[tauri::command]
pub fn process_metrics(pids: Vec<u32>) -> Value {
    let mut unique = pids.into_iter().filter(|pid| *pid != 0).collect::<Vec<_>>();
    unique.sort_unstable();
    unique.dedup();
    unique.truncate(128);
    let wanted = unique.iter().copied().collect::<HashSet<_>>();
    let system = system_ticks();
    let mut cpu_points = CPU_POINTS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap();
    let gpu = gpu_samples();
    let audio = audio_samples(&wanted);
    let mut processes = Vec::with_capacity(unique.len());
    for pid in &unique {
        let (mut sample, current) = process_sample(*pid, system, cpu_points.get(pid).copied());
        if let Some(current) = current {
            cpu_points.insert(*pid, current);
        } else {
            cpu_points.remove(pid);
        }
        let object = sample.as_object_mut().unwrap();
        object.insert(
            "gpu".into(),
            match &gpu {
                Ok(Some(values)) => json!({"available": true, "percent": values.get(pid).copied().unwrap_or(0.0), "reason": null}),
                Ok(None) => json!({"available": false, "percent": null, "reason": "warming-up"}),
                Err(reason) => json!({"available": false, "percent": null, "reason": reason}),
            },
        );
        object.insert(
            "audio".into(),
            match &audio {
                Ok(values) => {
                    let value = values.get(pid).copied().unwrap_or_default();
                    json!({
                        "available": true,
                        "hasSession": value.has_session,
                        "sessionActive": value.session_active,
                        "peak": value.peak,
                        "playing": value.peak.map(|peak| peak > 0.0005),
                        "reason": if value.meter_failed { Some("meter-unavailable") } else { None },
                    })
                }
                Err(reason) => json!({
                    "available": false, "hasSession": null, "sessionActive": null,
                    "peak": null, "playing": null, "reason": reason,
                }),
            },
        );
        processes.push(sample);
    }
    cpu_points.retain(|pid, _| wanted.contains(pid));
    json!({
        "sampledAtMs": SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
        "processes": processes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn gpu_instance_pid_parser_is_strict() {
        assert_eq!(
            pid_from_gpu_instance("pid_1234_luid_0x0000_phys_0_eng_0_engtype_3D"),
            Some(1234)
        );
        assert_eq!(pid_from_gpu_instance("not-a-gpu-instance"), None);
    }

    #[test]
    fn current_process_has_real_cpu_and_memory_samples() {
        let pid = std::process::id();
        let first = process_metrics(vec![pid]);
        thread::sleep(Duration::from_millis(120));
        let second = process_metrics(vec![pid]);
        let process = &second["processes"][0];
        assert_eq!(process["pid"], pid);
        assert_eq!(process["alive"], true);
        assert_eq!(process["memory"]["available"], true);
        assert!(process["memory"]["workingSetBytes"].as_u64().unwrap_or(0) > 0);
        assert_eq!(
            process["cpu"]["available"], true,
            "first={first}; second={second}"
        );
        for metric in ["gpu", "audio"] {
            assert!(process[metric]["available"].is_boolean());
            if process[metric]["available"] == false {
                assert!(process[metric]["reason"].is_string());
            }
        }
    }
}
