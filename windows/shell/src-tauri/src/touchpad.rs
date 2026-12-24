//! 笔记本触控板在桌面空白处双指滚动画布。
//!
//! 鼠标滚轮靠 stick.rs 的低级鼠标钩子截到后转给页面；精确式触控板（PTP）的双指滚动在桌面上
//! 通常不会变成滚轮消息（桌面图标列表用 DirectManipulation 直接消化了），钩子看不到，
//! 所以光标只有落在页面控件上（WebView 自己处理触控板）时才滚得动。
//!
//! 这里改用原始输入：一个只收消息的隐藏窗口订阅触控板的 HID 报告（后台也收），
//! 用 hid.dll 解析出每根手指的按下状态、编号和纵坐标；恰好两根手指时按平均纵向位移换算成
//! 滚轮单位，光标在桌面空白处（和鼠标滚轮同一个判断）才转给页面。鼠标钩子刚转发过滚轮时不重复转发。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::stick::{self, Point};

/// 两指从触控板一头划到另一头，画布滚动的像素数（页面按 120 单位 = 100 像素换算）
const PIXELS_PER_PAD: f64 = 1600.0;
/// 攒够这么久再发一次，触控板报告 100Hz 以上，每条都 eval 太浪费
const FLUSH_MS: u64 = 16;
/// 鼠标钩子这么久之内转发过滚轮，就认为这次滚动已经有滚轮消息了
const HOOK_GRACE_MS: u64 = 250;

const PAGE_DIGITIZER: u16 = 0x0D;
const PAGE_GENERIC: u16 = 0x01;
const USAGE_TOUCHPAD: u16 = 0x05;
const USAGE_TIP_SWITCH: u16 = 0x42;
const USAGE_CONTACT_ID: u16 = 0x51;
const USAGE_CONTACT_COUNT: u16 = 0x54;
const USAGE_Y: u16 = 0x31;

// ---------------------------------------------------------------- 手势（纯逻辑，可单测）

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Contact {
    pub id: u32,
    pub y: i32,
}

/// 连续几帧的双指纵向位移。手指数不是 2、或者换了手指，就重新开始，不补跳变。
#[derive(Default)]
pub struct Gesture {
    last: HashMap<u32, i32>,
}

impl Gesture {
    /// 喂一帧触点，返回这一帧两指平均的纵向位移（设备逻辑单位，向下为正）；不是双指滚动返回 None
    pub fn frame(&mut self, contacts: &[Contact]) -> Option<f64> {
        if contacts.len() != 2 {
            self.last.clear();
            return None;
        }
        let same_fingers = contacts.iter().all(|c| self.last.contains_key(&c.id));
        let delta = if same_fingers && self.last.len() == 2 {
            Some(
                contacts
                    .iter()
                    .map(|c| (c.y - self.last[&c.id]) as f64)
                    .sum::<f64>()
                    / 2.0,
            )
        } else {
            None
        };
        self.last = contacts.iter().map(|c| (c.id, c.y)).collect();
        delta.filter(|d| *d != 0.0)
    }
}

/// 设备纵向位移 → 滚轮单位（120 一格，正数往上滚）。
/// natural = 系统设置「向下滑动时向上滚动」（Windows 默认）：手指往下，内容跟着往下，也就是往上滚。
pub fn wheel_delta(dy: f64, range_y: f64, natural: bool) -> f64 {
    if range_y <= 0.0 {
        return 0.0;
    }
    let pixels = dy / range_y * PIXELS_PER_PAD;
    let units = pixels * 1.2;
    if natural {
        units
    } else {
        -units
    }
}

// ---------------------------------------------------------------- Win32 / HID

#[repr(C)]
#[allow(dead_code)]
struct WndClassExW {
    size: u32,
    style: u32,
    proc_: unsafe extern "system" fn(isize, u32, usize, isize) -> isize,
    cls_extra: i32,
    wnd_extra: i32,
    instance: isize,
    icon: isize,
    cursor: isize,
    background: isize,
    menu_name: *const u16,
    class_name: *const u16,
    icon_sm: isize,
}

#[repr(C)]
#[allow(dead_code)]
struct Msg {
    hwnd: isize,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    pt: Point,
    private: u32,
}

#[repr(C)]
struct RawInputDevice {
    usage_page: u16,
    usage: u16,
    flags: u32,
    target: isize,
}

#[repr(C)]
#[allow(dead_code)]
struct RawInputHeader {
    kind: u32,
    size: u32,
    device: isize,
    wparam: usize,
}

#[repr(C)]
#[allow(dead_code)]
#[derive(Default)]
struct HidpCaps {
    usage: u16,
    usage_page: u16,
    input_report_length: u16,
    output_report_length: u16,
    feature_report_length: u16,
    reserved: [u16; 17],
    link_collection_nodes: u16,
    input_button_caps: u16,
    input_value_caps: u16,
    input_data_indices: u16,
    output_button_caps: u16,
    output_value_caps: u16,
    output_data_indices: u16,
    feature_button_caps: u16,
    feature_value_caps: u16,
    feature_data_indices: u16,
}

#[repr(C)]
#[allow(dead_code)]
#[derive(Clone, Copy, Default)]
struct HidpValueCaps {
    usage_page: u16,
    report_id: u8,
    is_alias: u8,
    bit_field: u16,
    link_collection: u16,
    link_usage: u16,
    link_usage_page: u16,
    is_range: u8,
    is_string_range: u8,
    is_designator_range: u8,
    is_absolute: u8,
    has_null: u8,
    reserved: u8,
    bit_size: u16,
    report_count: u16,
    reserved2: [u16; 5],
    units_exp: u32,
    units: u32,
    logical_min: i32,
    logical_max: i32,
    physical_min: i32,
    physical_max: i32,
    /// NotRange.Usage / Range.UsageMin（两者在同一位置）
    usage: u16,
    rest: [u16; 7],
}

// TranslateMessage / DispatchMessageW 在 main.rs 的桌面层消息循环里也声明过，那边用的是它自己的 Msg 类型
#[allow(clashing_extern_declarations)]
#[link(name = "user32")]
extern "system" {
    fn RegisterClassExW(class: *const WndClassExW) -> u16;
    fn CreateWindowExW(
        ex_style: u32,
        class: *const u16,
        title: *const u16,
        style: u32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        parent: isize,
        menu: isize,
        instance: isize,
        param: *mut core::ffi::c_void,
    ) -> isize;
    fn DefWindowProcW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    fn GetMessageW(msg: *mut Msg, hwnd: isize, min: u32, max: u32) -> i32;
    fn TranslateMessage(msg: *const Msg) -> i32;
    fn DispatchMessageW(msg: *const Msg) -> isize;
    fn RegisterRawInputDevices(devices: *const RawInputDevice, count: u32, size: u32) -> i32;
    fn GetRawInputData(
        input: isize,
        command: u32,
        data: *mut u8,
        size: *mut u32,
        header: u32,
    ) -> u32;
    fn GetRawInputDeviceInfoW(device: isize, command: u32, data: *mut u8, size: *mut u32) -> u32;
    fn GetCursorPos(pt: *mut Point) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> isize;
}

#[link(name = "advapi32")]
extern "system" {
    fn RegGetValueW(
        key: isize,
        subkey: *const u16,
        value: *const u16,
        flags: u32,
        kind: *mut u32,
        data: *mut u8,
        size: *mut u32,
    ) -> i32;
}

#[link(name = "hid")]
extern "system" {
    fn HidP_GetCaps(preparsed: *const u8, caps: *mut HidpCaps) -> i32;
    fn HidP_GetValueCaps(
        kind: i32,
        caps: *mut HidpValueCaps,
        length: *mut u16,
        preparsed: *const u8,
    ) -> i32;
    fn HidP_GetUsageValue(
        kind: i32,
        page: u16,
        link: u16,
        usage: u16,
        value: *mut u32,
        preparsed: *const u8,
        report: *const u8,
        length: u32,
    ) -> i32;
    fn HidP_GetUsages(
        kind: i32,
        page: u16,
        link: u16,
        usages: *mut u16,
        length: *mut u32,
        preparsed: *const u8,
        report: *const u8,
        report_length: u32,
    ) -> i32;
}

const HIDP_INPUT: i32 = 0;
const HIDP_STATUS_SUCCESS: i32 = 0x0011_0000;
const HWND_MESSAGE: isize = -3;
const WM_INPUT: u32 = 0x00FF;
const RID_INPUT: u32 = 0x1000_0003;
const RIDI_PREPARSEDDATA: u32 = 0x2000_0005;
const RIM_TYPEHID: u32 = 2;
const RIDEV_INPUTSINK: u32 = 0x0000_0100;
const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as i32 as isize;
const RRF_RT_REG_DWORD: u32 = 0x10;

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

/// 一台触控板：解析报告要用的预解析数据，以及每根手指所在的链接集合和纵坐标范围
struct Device {
    preparsed: Vec<u8>,
    fingers: Vec<u16>,
    range_y: f64,
    contact_count_link: Option<u16>,
}

fn load_device(handle: isize) -> Option<Device> {
    let mut size = 0u32;
    unsafe { GetRawInputDeviceInfoW(handle, RIDI_PREPARSEDDATA, std::ptr::null_mut(), &mut size) };
    if size == 0 {
        return None;
    }
    let mut preparsed = vec![0u8; size as usize];
    if unsafe {
        GetRawInputDeviceInfoW(
            handle,
            RIDI_PREPARSEDDATA,
            preparsed.as_mut_ptr(),
            &mut size,
        )
    } == u32::MAX
    {
        return None;
    }
    let mut caps = HidpCaps::default();
    if unsafe { HidP_GetCaps(preparsed.as_ptr(), &mut caps) } != HIDP_STATUS_SUCCESS {
        return None;
    }
    let mut count = caps.input_value_caps;
    let mut values = vec![HidpValueCaps::default(); count as usize];
    if count == 0
        || unsafe {
            HidP_GetValueCaps(
                HIDP_INPUT,
                values.as_mut_ptr(),
                &mut count,
                preparsed.as_ptr(),
            )
        } != HIDP_STATUS_SUCCESS
    {
        return None;
    }
    values.truncate(count as usize);
    let mut fingers = Vec::new();
    let mut range_y = 0.0;
    let mut contact_count_link = None;
    for v in &values {
        if v.usage_page == PAGE_GENERIC && v.usage == USAGE_Y && v.is_range == 0 {
            if !fingers.contains(&v.link_collection) {
                fingers.push(v.link_collection);
            }
            range_y = f64::from(v.logical_max - v.logical_min);
        } else if v.usage_page == PAGE_DIGITIZER
            && v.usage == USAGE_CONTACT_COUNT
            && v.is_range == 0
        {
            contact_count_link = Some(v.link_collection);
        }
    }
    if fingers.is_empty() || range_y <= 0.0 {
        return None;
    }
    crate::log_line(&format!(
        "[touchpad] 识别到触控板：{} 个手指集合，纵向范围 {range_y}，{}",
        fingers.len(),
        if contact_count_link.is_some() {
            "带触点计数"
        } else {
            "无触点计数"
        }
    ));
    Some(Device {
        preparsed,
        fingers,
        range_y,
        contact_count_link,
    })
}

impl Device {
    fn value(&self, report: &[u8], page: u16, link: u16, usage: u16) -> Option<u32> {
        let mut value = 0u32;
        let status = unsafe {
            HidP_GetUsageValue(
                HIDP_INPUT,
                page,
                link,
                usage,
                &mut value,
                self.preparsed.as_ptr(),
                report.as_ptr(),
                report.len() as u32,
            )
        };
        (status == HIDP_STATUS_SUCCESS).then_some(value)
    }

    fn touching(&self, report: &[u8], link: u16) -> bool {
        let mut usages = [0u16; 16];
        let mut length = usages.len() as u32;
        let status = unsafe {
            HidP_GetUsages(
                HIDP_INPUT,
                PAGE_DIGITIZER,
                link,
                usages.as_mut_ptr(),
                &mut length,
                self.preparsed.as_ptr(),
                report.as_ptr(),
                report.len() as u32,
            )
        };
        status == HIDP_STATUS_SUCCESS && usages[..length as usize].contains(&USAGE_TIP_SWITCH)
    }

    /// 一份报告里按着的手指，以及报告声明的这一帧总触点数（分几份报告发一帧的设备只在第一份里给）
    fn parse(&self, report: &[u8]) -> (Vec<Contact>, Option<u32>) {
        let count = self
            .contact_count_link
            .and_then(|link| self.value(report, PAGE_DIGITIZER, link, USAGE_CONTACT_COUNT));
        let contacts = self
            .fingers
            .iter()
            .filter(|&&link| self.touching(report, link))
            .filter_map(|&link| {
                let y = self.value(report, PAGE_GENERIC, link, USAGE_Y)? as i32;
                let id = self
                    .value(report, PAGE_DIGITIZER, link, USAGE_CONTACT_ID)
                    .unwrap_or(link as u32);
                Some(Contact { id, y })
            })
            .collect();
        (contacts, count)
    }
}

/// 系统设置里的滚动方向：ScrollDirection 为 0（默认）是「向下滑动时向上滚动」，即跟手
fn natural_scrolling() -> bool {
    let subkey = wide(r"Software\Microsoft\Windows\CurrentVersion\PrecisionTouchPad");
    let name = wide("ScrollDirection");
    let mut value = 0u32;
    let mut size = 4u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            &mut value as *mut u32 as *mut u8,
            &mut size,
        )
    };
    status != 0 || value == 0
}

struct State {
    devices: HashMap<isize, Option<Device>>,
    gesture: Gesture,
    /// 分几份报告的一帧：还差几个触点、已经收到的触点
    pending: Option<(u32, Vec<Contact>)>,
    natural: bool,
    accum: f64,
    last_flush: u64,
    blocked: bool,
}

thread_local! {
    static STATE: std::cell::RefCell<State> = std::cell::RefCell::new(State {
        devices: HashMap::new(),
        gesture: Gesture::default(),
        pending: None,
        natural: true,
        accum: 0.0,
        last_flush: 0,
        blocked: false,
    });
}

fn on_frame(state: &mut State, contacts: &[Contact], range_y: f64) {
    let was_scrolling = !state.gesture.last.is_empty();
    let Some(dy) = state.gesture.frame(contacts) else {
        if contacts.len() != 2 {
            state.accum = 0.0;
            state.blocked = false;
        }
        return;
    };
    if !was_scrolling {
        state.natural = natural_scrolling();
    }
    let now = stick::now_ms();
    // 这次滚动已经有滚轮消息了（鼠标钩子刚转过），整次手势都不再重复转发
    if now.saturating_sub(stick::last_hook_forward_ms()) < HOOK_GRACE_MS {
        state.blocked = true;
    }
    if state.blocked {
        return;
    }
    state.accum += wheel_delta(dy, range_y, state.natural);
    if now.saturating_sub(state.last_flush) < FLUSH_MS || state.accum.abs() < 1.0 {
        return;
    }
    let mut pt = Point { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) } != 0 && stick::canvas_scroll_target(pt, false) {
        stick::dispatch_canvas_wheel(state.accum, false);
    }
    state.accum = 0.0;
    state.last_flush = now;
}

fn on_input(lparam: isize) {
    let header_size = std::mem::size_of::<RawInputHeader>() as u32;
    let mut size = 0u32;
    unsafe {
        GetRawInputData(
            lparam,
            RID_INPUT,
            std::ptr::null_mut(),
            &mut size,
            header_size,
        )
    };
    if size < header_size + 8 {
        return;
    }
    let mut buffer = vec![0u8; size as usize];
    if unsafe {
        GetRawInputData(
            lparam,
            RID_INPUT,
            buffer.as_mut_ptr(),
            &mut size,
            header_size,
        )
    } == u32::MAX
    {
        return;
    }
    let header = unsafe { &*(buffer.as_ptr() as *const RawInputHeader) };
    if header.kind != RIM_TYPEHID {
        return;
    }
    let body = &buffer[header_size as usize..];
    let report_size = u32::from_ne_bytes([body[0], body[1], body[2], body[3]]) as usize;
    let report_count = u32::from_ne_bytes([body[4], body[5], body[6], body[7]]) as usize;
    let reports = &body[8..];
    STATE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let state = &mut *guard;
        let (range_y, frames) = {
            let State {
                devices, pending, ..
            } = &mut *state;
            let device = devices
                .entry(header.device)
                .or_insert_with(|| load_device(header.device));
            let Some(device) = device.as_ref() else {
                return;
            };
            let range_y = device.range_y;
            let mut frames = Vec::new();
            for index in 0..report_count {
                let Some(report) = reports.get(index * report_size..(index + 1) * report_size)
                else {
                    break;
                };
                let (contacts, count) = device.parse(report);
                match (count, pending.take()) {
                    // 新的一帧：声明了总触点数，这份报告放不下就等后面的
                    (Some(total), _) if total > 0 => {
                        if contacts.len() as u32 >= total {
                            frames.push(contacts);
                        } else {
                            *pending = Some((total, contacts));
                        }
                    }
                    // 同一帧的后续报告
                    (_, Some((total, mut collected))) => {
                        collected.extend(contacts);
                        if collected.len() as u32 >= total {
                            frames.push(collected);
                        } else {
                            *pending = Some((total, collected));
                        }
                    }
                    // 没有触点计数的设备：一份报告就是一帧
                    _ => frames.push(contacts),
                }
            }
            (range_y, frames)
        };
        for contacts in frames {
            on_frame(state, &contacts, range_y);
        }
    });
}

unsafe extern "system" fn window_proc(
    hwnd: isize,
    msg: u32,
    wparam: usize,
    lparam: isize,
) -> isize {
    if msg == WM_INPUT {
        on_input(lparam);
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

/// 建一个只收消息的窗口并订阅触控板的原始输入（RIDEV_INPUTSINK：窗口不在前台也收）。要在之后泵消息的线程上调用。
unsafe fn create_input_window() -> Result<isize, &'static str> {
    let class_name = wide("WinAutoTouchpadInput");
    let instance = GetModuleHandleW(std::ptr::null());
    let class = WndClassExW {
        size: std::mem::size_of::<WndClassExW>() as u32,
        style: 0,
        proc_: window_proc,
        cls_extra: 0,
        wnd_extra: 0,
        instance,
        icon: 0,
        cursor: 0,
        background: 0,
        menu_name: std::ptr::null(),
        class_name: class_name.as_ptr(),
        icon_sm: 0,
    };
    // 重复注册同名类会失败但类已经在了，不影响下面建窗口
    RegisterClassExW(&class);
    let hwnd = CreateWindowExW(
        0,
        class_name.as_ptr(),
        class_name.as_ptr(),
        0,
        0,
        0,
        0,
        0,
        HWND_MESSAGE,
        0,
        instance,
        std::ptr::null_mut(),
    );
    if hwnd == 0 {
        return Err("创建原始输入窗口失败");
    }
    let device = RawInputDevice {
        usage_page: PAGE_DIGITIZER,
        usage: USAGE_TOUCHPAD,
        flags: RIDEV_INPUTSINK,
        target: hwnd,
    };
    if RegisterRawInputDevices(&device, 1, std::mem::size_of::<RawInputDevice>() as u32) == 0 {
        return Err("订阅触控板原始输入失败");
    }
    Ok(hwnd)
}

static STARTED: AtomicBool = AtomicBool::new(false);

/// 在自己的线程上开原始输入窗口并泵消息。没有触控板的机器上什么也不会发生。
pub fn start() {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| unsafe {
        if let Err(why) = create_input_window() {
            crate::log_line(&format!("[touchpad] {why}，触控板双指滚动不可用"));
            return;
        }
        let mut msg: Msg = std::mem::zeroed();
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        create_input_window, natural_scrolling, wheel_delta, Contact, Gesture, HidpCaps,
        HidpValueCaps,
    };

    fn two(a: i32, b: i32) -> [Contact; 2] {
        [Contact { id: 1, y: a }, Contact { id: 2, y: b }]
    }

    #[test]
    fn two_finger_frames_give_the_mean_vertical_motion() {
        let mut g = Gesture::default();
        assert_eq!(g.frame(&two(100, 120)), None, "第一帧只建立基线");
        assert_eq!(g.frame(&two(110, 130)), Some(10.0));
        assert_eq!(g.frame(&two(104, 120)), Some(-8.0));
        assert_eq!(g.frame(&two(104, 120)), None, "没动不产生滚动");
    }

    #[test]
    fn other_finger_counts_and_finger_changes_reset_the_gesture() {
        let mut g = Gesture::default();
        g.frame(&two(100, 100));
        assert_eq!(
            g.frame(&[Contact { id: 1, y: 150 }]),
            None,
            "单指是移动光标，不滚"
        );
        assert_eq!(
            g.frame(&two(200, 200)),
            None,
            "重新两指按下只建立基线，不补跳变"
        );
        let three = [
            Contact { id: 1, y: 0 },
            Contact { id: 2, y: 0 },
            Contact { id: 3, y: 0 },
        ];
        assert_eq!(g.frame(&three), None, "三指手势归系统");
        g.frame(&two(0, 0));
        assert_eq!(
            g.frame(&[Contact { id: 1, y: 10 }, Contact { id: 7, y: 10 }]),
            None,
            "换了手指重新开始"
        );
    }

    #[test]
    fn natural_scrolling_follows_the_fingers() {
        // 手指往下 → 内容往下 → 滚轮正值（往上滚）；整板高度对应 1600 像素 = 1920 滚轮单位
        assert_eq!(wheel_delta(500.0, 1000.0, true), 960.0);
        assert_eq!(wheel_delta(500.0, 1000.0, false), -960.0);
        assert_eq!(wheel_delta(10.0, 0.0, true), 0.0);
    }

    #[test]
    fn win32_structs_match_the_sdk_layout() {
        assert_eq!(std::mem::size_of::<HidpCaps>(), 64);
        assert_eq!(std::mem::size_of::<HidpValueCaps>(), 72);
        assert_eq!(std::mem::size_of::<super::RawInputHeader>(), 24);
        assert_eq!(std::mem::size_of::<super::RawInputDevice>(), 16);
    }

    #[test]
    fn reading_the_scroll_direction_setting_does_not_fail() {
        let _ = natural_scrolling();
    }

    #[test]
    fn the_system_accepts_the_touchpad_raw_input_subscription() {
        // 没有触控板的机器上订阅也应成功，只是收不到报告
        std::thread::spawn(|| unsafe { create_input_window() })
            .join()
            .unwrap()
            .expect("应能创建原始输入窗口并订阅触控板");
    }
}
