//! 独立的只读遥测探针，供端到端测试使用。
//!
//! 用法：cargo run --bin telemetry_probe -- --samples 3 --interval-ms 1000 PID [PID...]
//! 每次采样输出一行 JSON；不启动 Tauri、不枚举/移动/关闭任何窗口。

#[path = "../telemetry.rs"]
mod telemetry;

use std::{env, process, thread, time::Duration};

fn usage(message: &str) -> ! {
    eprintln!("{message}");
    eprintln!("usage: telemetry_probe [--samples N] [--interval-ms MS] PID [PID...]");
    process::exit(2);
}

fn parse_positive(value: Option<String>, name: &str) -> u64 {
    let raw = value.unwrap_or_else(|| usage(&format!("missing value for {name}")));
    raw.parse::<u64>()
        .ok()
        .filter(|number| *number > 0)
        .unwrap_or_else(|| usage(&format!("{name} must be a positive integer")))
}

fn main() {
    let mut samples = 2u64;
    let mut interval_ms = 1000u64;
    let mut pids = Vec::new();
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--samples" => samples = parse_positive(args.next(), "--samples"),
            "--interval-ms" => interval_ms = parse_positive(args.next(), "--interval-ms"),
            "-h" | "--help" => {
                println!("usage: telemetry_probe [--samples N] [--interval-ms MS] PID [PID...]");
                return;
            }
            _ if arg.starts_with('-') => usage(&format!("unknown option: {arg}")),
            _ => {
                let pid = arg
                    .parse::<u32>()
                    .ok()
                    .filter(|pid| *pid != 0)
                    .unwrap_or_else(|| usage(&format!("invalid PID: {arg}")));
                pids.push(pid);
            }
        }
    }
    if pids.is_empty() {
        usage("at least one PID is required");
    }
    pids.sort_unstable();
    pids.dedup();
    if pids.len() > 128 {
        usage("at most 128 unique PIDs are allowed");
    }

    for index in 0..samples {
        println!("{}", telemetry::process_metrics(pids.clone()));
        if index + 1 < samples {
            thread::sleep(Duration::from_millis(interval_ms));
        }
    }
}
