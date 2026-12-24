import threading
import time
import configparser
import re
import csv
import os
from datetime import datetime, timedelta
import win32gui
from win32_window_monitor import (
    set_win_event_hook,
    unhook_win_event,
    HookEvent,
    run_message_loop,
    stop_message_loop,
)
from win32_auto import WinPROCESS
import AIservice
from paths import task_dir

def resolve_task_file_path(file_path):
    file_path = os.path.expandvars(os.path.expanduser(str(file_path or "daily_app_usage.csv")))
    if os.path.isabs(file_path):
        return file_path
    # 使用记录是用户数据，放用户数据目录的 task\，不能放在会被更新覆盖的代码目录里
    return str(task_dir() / file_path)

class MonitorThread(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.buffer = []
        self.lock = threading.Lock()
        self.last_upload_time = datetime.now()
        self.running = True
        self.hook_handle = None
        
        # 无效记录过滤权重: 使用时间占比低于此值的窗口将被过滤
        self.invalid_weight = 0.1
        
        # 工作记录字典: {进程名: {窗口标题: 使用时间(秒)}}
        self.work_records = {}
        # 焦点缓存: [触发时间, 进程名, 窗口标题]
        self.focus_cache = None
        
        # Load Config
        self.config = configparser.ConfigParser(interpolation=None)
        self.config.read('config.ini', encoding='utf-8')
        
        self.local_csv_path = resolve_task_file_path(
            self.config['DEFAULT'].get('jobActivityCsvFile', 'daily_app_usage.csv')
        )

    def run(self):
        # Start background checker and uploader
        self.checker_thread = threading.Thread(target=self.process_loop, daemon=True)
        self.checker_thread.start()
        
        # Register Hook
        print("MonitorThread: Registering system hook...")
        try:
            self.hook_handle = set_win_event_hook(self.callback, HookEvent.SYSTEM_FOREGROUND)
            run_message_loop()
        except Exception as e:
            print(f"MonitorThread Hook Error: {e}")
        finally:
            if self.hook_handle:
                unhook_win_event(self.hook_handle)
                self.hook_handle = None
            self.running = False

    def stop(self):
        self.running = False
        if self.hook_handle:
            unhook_win_event(self.hook_handle)
            self.hook_handle = None
        stop_message_loop()
        checker_thread = getattr(self, "checker_thread", None)
        if checker_thread and checker_thread.is_alive():
            checker_thread.join(timeout=2)

    def callback(self, hWinEventHook, event, hwnd, idObject, idChild, dwEventThread, dwmsEventTime):
        try:
            title = win32gui.GetWindowText(hwnd)
            pid = WinPROCESS.get_pid_from_hwnd(hwnd)
            process_name = WinPROCESS.get_process_name_from_pid(pid)
            current_time = datetime.now()
            
            with self.lock:
                # 如果有缓存，计算上一个窗口的使用时间并累计
                if self.focus_cache is not None:
                    last_time, last_process, last_title = self.focus_cache
                    duration = (current_time - last_time).total_seconds()
                    
                    # 累计到工作记录字典
                    if last_process not in self.work_records:
                        self.work_records[last_process] = {}
                    if last_title not in self.work_records[last_process]:
                        self.work_records[last_process][last_title] = 0.0
                    self.work_records[last_process][last_title] += duration
                
                # 避免重复事件
                if self.focus_cache is not None:
                    _, cache_process, cache_title = self.focus_cache
                    if cache_process == process_name and cache_title == title:
                        return
                
                # 更新缓存为当前窗口
                self.focus_cache = [current_time, process_name, title]
                print(f"[{current_time.strftime('%H:%M:%S')}] 切换: {process_name} - {title}")
                print(self.work_records)
                
        except Exception as e:
            # Keep callback fast and silent mostly
            pass

    def process_loop(self):
        """Checks buffer and time conditions, then uploads if needed."""
        while self.running:
            try:
                snapshot = []
                should_upload = False
                trigger_reason = ""
                
                with self.lock:
                    now = datetime.now()
                    count = len(self.buffer)
                    time_diff = now - self.last_upload_time
                    
                    if count >= 100:
                        should_upload = True
                        trigger_reason = f"Count {count} >= 100"
                    elif time_diff > timedelta(minutes=30) and len(self.work_records) > 0:
                        should_upload = True
                        trigger_reason = f"Time {time_diff} > 30m"
                    
                    if should_upload:
                        # 把当前缓存变量的使用时间也计入 work_records
                        if self.focus_cache is not None:
                            last_time, last_process, last_title = self.focus_cache
                            duration = (now - last_time).total_seconds()
                            if last_process not in self.work_records:
                                self.work_records[last_process] = {}
                            if last_title not in self.work_records[last_process]:
                                self.work_records[last_process][last_title] = 0.0
                            self.work_records[last_process][last_title] += duration
                            # 重置缓存的起始时间，避免下次重复计算
                            self.focus_cache[0] = now
                        
                        snapshot = self.work_records
                        self.work_records = {}
                        self.buffer = []
                        self.last_upload_time = now
                
                if should_upload and snapshot:
                    print(f"MonitorThread: Starting upload ({trigger_reason})...")
                    self.perform_upload(snapshot)
                
            except Exception as e:
                print(f"MonitorThread Process Loop Error: {e}")
            
            for _ in range(50):
                if not self.running:
                    break
                time.sleep(0.1)

    def get_buffer_snapshot(self):
        with self.lock:
            return list(self.buffer)
    
    def get_work_records_snapshot(self):
        """获取工作记录字典的快照"""
        with self.lock:
            import copy
            return copy.deepcopy(self.work_records)

    def generate_ai_summary(self, work_records):
        """根据工作记录字典生成时间统计文本"""
        if not work_records:
            return "没有记录"
        
        lines = []
        for process_name, titles_dict in work_records.items():
            lines.append(f"【{process_name}】")
            # 按使用时间排序窗口标题
            sorted_titles = sorted(titles_dict.items(), key=lambda x: x[1], reverse=True)
            for title, duration in sorted_titles:
                duration_formatted = self._format_duration(duration)
                # 截断过长的标题
                display_title = title[:50] + "..." if len(title) > 50 else title
                lines.append(f"  - {display_title}: {duration_formatted}")
        
        return "\n".join(lines)
    
    def _format_duration(self, seconds):
        """将秒数格式化为可读时间"""
        if seconds < 60:
            return f"{seconds:.0f}秒"
        elif seconds < 3600:
            minutes = seconds / 60
            return f"{minutes:.1f}分钟"
        else:
            hours = seconds / 3600
            return f"{hours:.1f}小时"

    def filter_invalid_records(self, work_records):
        """过滤无效记录: 计算每个窗口使用时间占总时间的比例，过滤掉低于 invalid_weight 的部分"""
        # 计算总使用时间
        total_time = sum(
            duration
            for titles_dict in work_records.values()
            for duration in titles_dict.values()
        )
        
        if total_time <= 0:
            return {}
        
        filtered = {}
        for process_name, titles_dict in work_records.items():
            filtered_titles = {
                title: duration
                for title, duration in titles_dict.items()
                if duration / total_time >= self.invalid_weight
            }
            if filtered_titles:
                filtered[process_name] = filtered_titles
        
        return filtered

    def save_records_to_csv(self, time_range, work_records_snapshot, summary):
        """Append app usage statistics to a local CSV file."""
        try:
            csv_dir = os.path.dirname(self.local_csv_path)
            if csv_dir:
                os.makedirs(csv_dir, exist_ok=True)

            file_exists = os.path.exists(self.local_csv_path) and os.path.getsize(self.local_csv_path) > 0
            with open(self.local_csv_path, 'a', newline='', encoding='utf-8-sig') as f:
                writer = csv.writer(f)
                if not file_exists:
                    writer.writerow([
                        "time_range",
                        "process_name",
                        "window_title",
                        "duration_seconds",
                        "duration_text",
                        "summary",
                    ])

                for process_name, titles_dict in work_records_snapshot.items():
                    for title, duration in titles_dict.items():
                        writer.writerow([
                            time_range,
                            process_name,
                            title,
                            f"{duration:.2f}",
                            self._format_duration(duration),
                            summary,
                        ])

            print(f"MonitorThread: Local CSV saved: {self.local_csv_path}")
        except Exception as e:
            print(f"MonitorThread CSV Save Error: {e}")

    def perform_upload(self, work_records_snapshot):
        if not work_records_snapshot:
            return

        # 过滤无效记录
        work_records_snapshot = self.filter_invalid_records(work_records_snapshot)
        if not work_records_snapshot:
            print("MonitorThread: All records filtered out, skipping upload.")
            return

        now = datetime.now()
        time_range = now.strftime('%Y-%m-%d %H:%M:%S')
        
        summary = self.generate_ai_summary(work_records_snapshot)
        self.save_records_to_csv(time_range, work_records_snapshot, summary)
        print(f"MonitorThread: Logged local activity: {time_range} | {summary}")
