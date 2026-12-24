from pathlib import Path
from openai import OpenAI
from google import genai
from google.genai import types
import pygame
import numpy as np
import os
import re
import shutil
import asyncio
import hashlib
import threading
import time
import ctypes
import configparser
from ctypes import wintypes

# key.txt文件的格式如下：
# base_url="https://api.openai.com/v1"
# api_key="sk-XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
# google_key="XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
# 其中，base_url是OpenAI API的基础URL，api_key是API的授权密钥，google_key是Google Gemini API的密钥。
base_url = None
api_key = None
google_key = None
# 语音合成：主引擎 edge-tts（免费联网神经语音），失败时降级到 Windows 自带
# SAPI5 语音（就是过去用 VBS 脚本 SAPI.SpVoice 合成的那种声音）。
Voice = "zh-CN-XiaoxiaoNeural"
# 其他可选：zh-CN-YunxiNeural(男) / zh-CN-XiaoyiNeural(女, 活泼) / zh-CN-YunjianNeural(男, 沉稳)
try:
    with open('key.txt', 'r', encoding='utf-8') as f:
        lines = f.readlines()
        for line in lines:
            if line.startswith('base_url='):
                base_url = line.strip().split('=', 1)[1].strip('"\'')
            elif line.startswith('api_key='):
                api_key = line.strip().split('=', 1)[1].strip('"\'')
            elif line.startswith('google_key='):
                google_key = line.strip().split('=', 1)[1].strip('"\'')
except FileNotFoundError:
    # 不再退出进程：语音朗读等不依赖 key 的功能照常可用，用到 CHAT 时再报错
    print("key.txt文件未找到，AI 对话不可用（请确保文件存在并包含base_url和api_key）")
except Exception as e:
    print(f"读取key.txt文件时出错: {e}")

# 获取当前脚本所在的绝对路径
script_dir = os.path.dirname(os.path.abspath(__file__))
# 构造子目录或文件的路径
data_path = os.path.join(script_dir, "data", "file.txt")

class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD),
        ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]

    def __init__(self, guid):
        import uuid

        value = uuid.UUID(guid)
        data = value.bytes_le
        self.Data1 = int.from_bytes(data[0:4], "little")
        self.Data2 = int.from_bytes(data[4:6], "little")
        self.Data3 = int.from_bytes(data[6:8], "little")
        self.Data4 = (ctypes.c_ubyte * 8).from_buffer_copy(data[8:16])


class PROPERTYKEY(ctypes.Structure):
    _fields_ = [
        ("fmtid", GUID),
        ("pid", wintypes.DWORD),
    ]


class PROPVARIANT_UNION(ctypes.Union):
    _fields_ = [
        ("ulVal", wintypes.ULONG),
        ("pwszVal", wintypes.LPWSTR),
    ]


class PROPVARIANT(ctypes.Structure):
    _anonymous_ = ("value",)
    _fields_ = [
        ("vt", wintypes.USHORT),
        ("wReserved1", wintypes.USHORT),
        ("wReserved2", wintypes.USHORT),
        ("wReserved3", wintypes.USHORT),
        ("value", PROPVARIANT_UNION),
    ]


def _com_method(obj, index, restype, *argtypes):
    vtable = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    prototype = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)
    return prototype(vtable[index])


def _check_hresult(hr):
    if hr < 0:
        raise OSError(f"Windows Core Audio call failed: 0x{hr & 0xffffffff:08x}")


def _read_property_string(store, key):
    prop = PROPVARIANT()
    get_value = _com_method(store, 5, ctypes.c_long, ctypes.POINTER(PROPERTYKEY), ctypes.POINTER(PROPVARIANT))
    _check_hresult(get_value(store, ctypes.byref(key), ctypes.byref(prop)))
    try:
        if prop.vt == 31 and prop.pwszVal:
            return prop.pwszVal
        return ""
    finally:
        ctypes.windll.ole32.PropVariantClear(ctypes.byref(prop))


def _read_property_ulong(store, key):
    prop = PROPVARIANT()
    get_value = _com_method(store, 5, ctypes.c_long, ctypes.POINTER(PROPERTYKEY), ctypes.POINTER(PROPVARIANT))
    _check_hresult(get_value(store, ctypes.byref(key), ctypes.byref(prop)))
    try:
        if prop.vt in (19, 23):
            return int(prop.ulVal)
        return None
    finally:
        ctypes.windll.ole32.PropVariantClear(ctypes.byref(prop))


def _get_default_output_device_name():
    """Return the Windows default playback endpoint name."""
    if os.name != "nt":
        return ""

    CLSCTX_INPROC_SERVER = 1
    eRender = 0
    eMultimedia = 1
    STGM_READ = 0
    COINIT_MULTITHREADED = 0
    RPC_E_CHANGED_MODE = -2147417850

    CLSID_MMDeviceEnumerator = GUID("{bcde0395-e52f-467c-8e3d-c4579291692e}")
    IID_IMMDeviceEnumerator = GUID("{a95664d2-9614-4f35-a746-de8db63617e6}")
    PKEY_Device_DeviceDesc = PROPERTYKEY(GUID("{a45c254e-df1c-4efd-8020-67d146a850e0}"), 2)
    PKEY_Device_FriendlyName = PROPERTYKEY(GUID("{a45c254e-df1c-4efd-8020-67d146a850e0}"), 14)
    initialized_com = False
    enumerator = ctypes.c_void_p()
    endpoint = ctypes.c_void_p()
    store = ctypes.c_void_p()

    try:
        hr = ctypes.windll.ole32.CoInitializeEx(None, COINIT_MULTITHREADED)
        if hr == RPC_E_CHANGED_MODE:
            initialized_com = False
        else:
            _check_hresult(hr)
            initialized_com = True

        ctypes.windll.ole32.CoCreateInstance.argtypes = [
            ctypes.POINTER(GUID),
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(GUID),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        ctypes.windll.ole32.CoCreateInstance.restype = ctypes.c_long
        _check_hresult(
            ctypes.windll.ole32.CoCreateInstance(
                ctypes.byref(CLSID_MMDeviceEnumerator),
                None,
                CLSCTX_INPROC_SERVER,
                ctypes.byref(IID_IMMDeviceEnumerator),
                ctypes.byref(enumerator),
            )
        )

        get_default = _com_method(
            enumerator,
            4,
            ctypes.c_long,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_void_p),
        )
        _check_hresult(get_default(enumerator, eRender, eMultimedia, ctypes.byref(endpoint)))

        open_property_store = _com_method(
            endpoint,
            4,
            ctypes.c_long,
            wintypes.DWORD,
            ctypes.POINTER(ctypes.c_void_p),
        )
        _check_hresult(open_property_store(endpoint, STGM_READ, ctypes.byref(store)))

        friendly_name = _read_property_string(store, PKEY_Device_FriendlyName)
        device_desc = _read_property_string(store, PKEY_Device_DeviceDesc)
        return f"{friendly_name} {device_desc}".strip()
    except Exception as e:
        print(f"Failed to detect default audio output device, using normal volume: {e}")
        return ""
    finally:
        for obj in (store, endpoint, enumerator):
            if obj:
                try:
                    release = _com_method(obj, 2, wintypes.ULONG)
                    release(obj)
                except Exception:
                    pass
        if initialized_com:
            ctypes.windll.ole32.CoUninitialize()


def _load_low_volume_device_keywords():
    # 音量配置用户会改，读用户数据目录；没有就回落到仓库里的副本
    config_path = Path(__file__).parent / "audio_device_config.ini"
    try:
        from backend.paths import user_file

        user_copy = user_file("audio_device_config.ini")
        if user_copy.exists():
            config_path = user_copy
    except Exception:
        pass
    if not config_path.exists():
        return []

    config = configparser.ConfigParser(interpolation=None)
    config.read(config_path, encoding="utf-8")
    value = config.get("LowVolumeDevices", "names", fallback="")
    return [item.strip().lower() for item in value.split(",") if item.strip()]


def should_use_low_tts_volume():
    device_name = _get_default_output_device_name().lower()
    if not device_name:
        return False

    return any(keyword in device_name for keyword in _load_low_volume_device_keywords())


# 单段合成的最大字符数。合成引擎对超长文本会截断（edge-tts 长文可能中途
# 断流，超过 EDGE_TIMEOUT 也会被判失败），所以合成前先按此上限分段。
TTS_CHUNK_CHARS = 400
# 另存为时并行合成的线程数。合成是网络 I/O 等待，线程并行即可加速；
# 并发太高容易被服务端限流，4 是稳妥值
TTS_PARALLEL_WORKERS = 4


def split_text_for_tts(text, limit=None):
    """
    把长文切成不超过 limit 字符的片段列表，供逐段合成。

    优先在句末标点（。！？!?…；; 及换行）处切；单句超长再按逗号、顿号切；
    仍超长才硬切。字符原样保留，片段按顺序拼接即原文（首尾空白除外）。
    """
    if limit is None:
        limit = TTS_CHUNK_CHARS
    text = (text or "").strip()
    if not text:
        return []
    if len(text) <= limit:
        return [text]

    sentences = re.split(r'(?<=[。！？!?…；;\n])', text)
    pieces = []
    for s in sentences:
        if len(s) <= limit:
            pieces.append(s)
            continue
        for sub in re.split(r'(?<=[，,、：:])', s):
            while len(sub) > limit:
                pieces.append(sub[:limit])
                sub = sub[limit:]
            if sub:
                pieces.append(sub)

    chunks, cur = [], ""
    for p in pieces:
        if len(cur) + len(p) <= limit:
            cur += p
        else:
            if cur:
                chunks.append(cur)
            cur = p
    if cur:
        chunks.append(cur)
    return [c for c in chunks if c.strip()]


def _merge_audio_files(srcs, dst_base):
    """
    把同格式的多段音频合并成一个文件，返回 (目标 Path, 错误或 None)。

    mp3（edge-tts 同参数输出）：MPEG 是流式格式，直接字节拼接即可正常播放；
    wav（SAPI 输出）：用 wave 模块拼帧，要求各段参数一致。
    混合格式（合成中途断网导致部分降级）无法无损合并，返回错误。
    """
    suffixes = {p.suffix.lower() for p in srcs}
    if suffixes == {".mp3"}:
        dst = dst_base.with_suffix(".mp3")
        with open(dst, "wb") as out:
            for p in srcs:
                out.write(p.read_bytes())
        return dst, None
    if suffixes == {".wav"}:
        import wave
        dst = dst_base.with_suffix(".wav")
        try:
            with wave.open(str(dst), "wb") as out:
                params = None
                for p in srcs:
                    with wave.open(str(p), "rb") as r:
                        if params is None:
                            params = r.getparams()
                            out.setparams(params)
                        elif r.getparams()[:3] != params[:3]:  # 声道/位宽/采样率
                            raise ValueError("wav 分段参数不一致")
                        out.writeframes(r.readframes(r.getnframes()))
            return dst, None
        except Exception as e:
            try:
                dst.unlink()
            except OSError:
                pass
            return None, f"wav 合并失败: {e}"
    return None, "分段格式不一致（部分 mp3 部分 wav），无法合并"


def save_text_to_audio_files(text, voice=None, target_dir="."):
    """
    把文字合成为音频保存到 target_dir。长文自动分段合成后合并成一个
    完整文件输出；只有合并不了（格式混排）时才退回输出编号分段文件。

    返回 (已保存的文件路径列表, 错误信息或 None)。正常情况列表里只有
    一个合并后的文件；中途合成失败时列表里是已保存的分段。
    """
    if voice is None:
        voice = Voice
    chunks = split_text_for_tts(text)
    if not chunks:
        return [], "没有可合成的文字"

    stem = re.sub(r'[\\/:*?"<>|\s]+', "", text.strip()[:10]) or "朗读"
    stamp = time.strftime("%Y%m%d_%H%M%S")

    # 并行合成全部分段（网络 I/O 为主，线程池即可加速；命中缓存的段秒回）。
    # 相同内容的段先去重，避免两个线程同时写同一个缓存文件
    unique_chunks = list(dict.fromkeys(chunks))
    if len(unique_chunks) > 1:
        print(f"并行合成 {len(unique_chunks)} 段（{TTS_PARALLEL_WORKERS} 线程）")
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=TTS_PARALLEL_WORKERS) as pool:
        results = list(pool.map(lambda c: TTS().synthesize(c, voice=voice), unique_chunks))
    chunk_to_src = dict(zip(unique_chunks, results))
    srcs_all = [chunk_to_src[c] for c in chunks]

    if any(s is None for s in srcs_all):
        # 部分失败：把合成成功的段落存成编号文件，尽量不空手而归
        failed = [str(i) for i, s in enumerate(srcs_all, 1) if s is None]
        saved = []
        for j, src in enumerate(srcs_all, 1):
            if src is not None:
                dst = Path(target_dir) / f"{stem}_{stamp}_{j:02d}{src.suffix}"
                shutil.copyfile(src, dst)
                saved.append(dst)
        return saved, (f"第 {'、'.join(failed)} 段合成失败"
                       f"（共 {len(chunks)} 段，edge-tts 与本地 SAPI 均不可用）")
    srcs = srcs_all

    if len(srcs) == 1:
        dst = Path(target_dir) / f"{stem}_{stamp}{srcs[0].suffix}"
        shutil.copyfile(srcs[0], dst)
        return [dst], None

    # 多段：合并成一个完整文件
    merged, err = _merge_audio_files(srcs, Path(target_dir) / f"{stem}_{stamp}")
    if merged is not None:
        print(f"长文 {len(srcs)} 段已合并: {merged.name}")
        return [merged], None

    # 合并不了（罕见：中途降级导致 mp3/wav 混排），退回分段输出
    print(f"合并失败（{err}），改为输出分段文件")
    saved = []
    for j, src in enumerate(srcs, 1):
        dst = Path(target_dir) / f"{stem}_{stamp}_{j:02d}{src.suffix}"
        shutil.copyfile(src, dst)
        saved.append(dst)
    return saved, None


class TTS:
    """
    语音合成 + 播放。

    合成策略（免费，无需 API key）：
      1. edge-tts —— 微软免费神经网络语音，音质好，需要联网
      2. 失败降级 SAPI5 —— Windows 自带语音（过去 VBS 脚本
         SAPI.SpVoice 合成的那种声音），完全离线，保证有声
    """

    EDGE_TIMEOUT = 25  # edge-tts 合成超时（秒），断网时快速放弃转入降级

    def __init__(self):
        self.speech_file_path = None

    def _generate_filename_from_text(self, text, suffix=".mp3", voice=""):
        """按「语音名+文本」哈希生成缓存文件名。

        语音名必须参与哈希：否则同一段文字第一次用什么语音合成，
        之后换语言也只会命中旧缓存（表现为"另存的音频总是第一次的语言"）。
        """
        text_hash = hashlib.md5(f"{voice}|{text}".encode('utf-8')).hexdigest()
        stem = f"speech_{text_hash[:10]}"
        if suffix == ".wav":
            stem += "_sapi"  # 降级产物单独命名，联网恢复后仍会重新合成高音质版
        return Path(__file__).parent / f"{stem}{suffix}"

    def _synth_edge(self, words, voice, out_path):
        """edge-tts 合成 MP3。成功返回 True；未安装/断网/超时返回 False。"""
        try:
            import edge_tts
        except ImportError:
            print("edge-tts 未安装（pip install edge-tts），降级到本地 SAPI 语音")
            return False

        async def _go():
            await edge_tts.Communicate(words, voice).save(str(out_path))

        try:
            asyncio.run(asyncio.wait_for(_go(), timeout=self.EDGE_TIMEOUT))
        except Exception as e:
            print(f"edge-tts 合成失败({type(e).__name__}): {e}")
            return False

        if not out_path.exists() or out_path.stat().st_size < 512:
            print("edge-tts 输出为空，视为失败")
            try:
                out_path.unlink()
            except OSError:
                pass
            return False
        return True

    def _synth_sapi(self, words, out_path):
        """降级方案：Windows 自带 SAPI5 语音合成 WAV，完全离线。"""
        try:
            import pythoncom
            import win32com.client
        except ImportError:
            print("pywin32 未安装，SAPI 降级不可用")
            return False

        pythoncom.CoInitialize()
        try:
            stream = win32com.client.Dispatch("SAPI.SpFileStream")
            stream.Open(str(out_path), 3)  # 3 = SSFMCreateForWrite
            speaker = win32com.client.Dispatch("SAPI.SpVoice")
            speaker.AudioOutputStream = stream
            speaker.Speak(words)
            stream.Close()
        except Exception as e:
            print(f"SAPI 合成失败: {e}")
            try:
                if out_path.exists():
                    out_path.unlink()
            except OSError:
                pass
            return False
        finally:
            pythoncom.CoUninitialize()
        return True

    def synthesize(self, words, voice=Voice):
        """
        按「edge-tts -> SAPI」策略合成语音文件。
        返回音频文件路径（mp3 或 wav），全部失败返回 None。
        """
        mp3_path = self._generate_filename_from_text(words, ".mp3", voice)
        if mp3_path.exists():
            print(f"音频文件已存在: {mp3_path.name}")
            self.speech_file_path = mp3_path
            return mp3_path

        print(f"生成新音频文件: {mp3_path.name}")
        if self._synth_edge(words, voice, mp3_path):
            self.speech_file_path = mp3_path
            return mp3_path

        # ---- 降级：旧版本地语音 ----
        wav_path = self._generate_filename_from_text(words, ".wav", voice)
        if wav_path.exists():
            print(f"使用已缓存的降级音频: {wav_path.name}")
            self.speech_file_path = wav_path
            return wav_path
        print("降级到 Windows 本地 SAPI 语音合成")
        if self._synth_sapi(words, wav_path):
            self.speech_file_path = wav_path
            return wav_path

        print("语音合成全部失败（edge-tts 与 SAPI 均不可用）")
        return None

    def post(self, words="欢迎使用", voice=Voice):
        """仅合成不播放，保持旧接口。"""
        self.synthesize(words, voice)
        return self

    def read_text(self, words="欢迎使用", voice=Voice, stop_checker=None, on_playing=None):
        """Read text aloud; 长文自动分段，播放当前段的同时后台预取下一段。
        on_playing(bool)：真正出声时报 True，这一段放完（或被停）报 False，界面据此显示「正在出声」"""
        chunks = split_text_for_tts(words)
        if not chunks:
            return
        if len(chunks) == 1:
            path = self.synthesize(chunks[0], voice)
            if path is None:
                return
            if stop_checker and stop_checker():
                return
            return self.play_audio(file=path, stop_checker=stop_checker, on_playing=on_playing)

        print(f"长文分段朗读: 共 {len(chunks)} 段")
        current = self.synthesize(chunks[0], voice)
        for i in range(len(chunks)):
            if stop_checker and stop_checker():
                return
            # 预取：播放第 i 段的同时，在后台合成第 i+1 段
            prefetch_result = {}
            prefetch = None
            if i + 1 < len(chunks):
                def _prefetch(nxt=chunks[i + 1]):
                    # 独立 TTS 实例，避免并发改写 self.speech_file_path
                    prefetch_result["path"] = TTS().synthesize(nxt, voice)
                prefetch = threading.Thread(target=_prefetch, daemon=True)
                prefetch.start()

            if current is None:
                print(f"第 {i + 1}/{len(chunks)} 段合成失败，跳过")
            else:
                self.play_audio(file=current, stop_checker=stop_checker,
                                preroll=(i == 0), on_playing=on_playing)
            if prefetch:
                prefetch.join()
                current = prefetch_result.get("path")

    def play_audio(self, file=None, stop_checker=None, preroll=True, on_playing=None):
        pygame.mixer.init(frequency=44100, size=-16, channels=1)
        playback_volume = 0.3 if should_use_low_tts_volume() else 1.0

        # Use the generated filename if no file specified
        if file is None:
            file = self.speech_file_path.name

        # 0.5 秒静音前奏：唤醒蓝牙音箱之类的设备。分段续播时跳过（preroll=False），
        # 否则每段之间都会多出半秒空档
        if preroll:
            duration_secs = 0.5
            sample_rate = 44100
            n_samples = int(sample_rate * duration_secs)
            silence = np.zeros(n_samples, dtype=np.int16)

            sound = pygame.mixer.Sound(silence)
            sound.set_volume(playback_volume)
            sound.play()
            for _ in range(int(duration_secs * 20)):
                if stop_checker and stop_checker():
                    pygame.mixer.stop()
                    return
                pygame.time.delay(50)

        if stop_checker and stop_checker():
            return

        # 统一使用脚本路径下的 mp3 文件
        file_path = Path(__file__).parent / file
        pygame.mixer.music.load(str(file_path))
        pygame.mixer.music.set_volume(playback_volume)
        pygame.mixer.music.play()
        if on_playing:
            on_playing(True)
        try:
            while pygame.mixer.music.get_busy():
                if stop_checker and stop_checker():
                    pygame.mixer.music.stop()
                    break
                time.sleep(0.05)
        finally:
            if on_playing:
                on_playing(False)

    @staticmethod
    def fade_out_current_audio(ms=600):
        """正在播放的音频在 ms 毫秒内渐弱到停（pygame 2.1.4 起 fadeout 不阻塞）。"""
        try:
            if pygame.mixer.get_init():
                pygame.mixer.music.fadeout(int(ms))
                pygame.mixer.fadeout(int(ms))
        except Exception as e:
            print(f"渐弱音频时出错: {e}")

    @staticmethod
    def stop_current_audio():
        """Stop any audio currently playing through pygame."""
        try:
            if pygame.mixer.get_init():
                pygame.mixer.music.stop()
                pygame.mixer.stop()
        except Exception as e:
            print(f"停止音频时出错: {e}")

class CHAT:
    def __init__(self):
        """
        初始化CHAT客户端，从key.txt文件读取配置
        """
        if not api_key:
            raise RuntimeError("key.txt 未找到或缺少 api_key，AI 对话不可用")
        self.client = OpenAI(
            base_url=base_url,
            api_key=api_key
        )
        # 最近一次请求失败的原因（如 403 账号迁移），调用方拿到 None 时用它给用户提示
        self.last_error = None
        # 初始化Google Gemini客户端
        self.google_client = None
        if google_key:
            self.google_client = genai.Client(api_key=google_key)
    
    def post(self, message, model="deepseek-v3.2-thinking", timeout=100):
        """
        发送聊天请求（底层方法）
        
        Args:
            message: 要发送的消息内容
            model: 使用的模型，默认gpt-4o
            timeout: 超时时间（秒），默认100
            
        Returns:
            API响应结果
        """
        try:
            response = self.client.chat.completions.create(
                model=model,
                messages=[
                    {"role": "user", "content": message},
                ],
                timeout=timeout,
            )
            self.last_error = None
            return response
        except Exception as e:
            print(f"聊天请求失败: {e}")
            self.last_error = str(e)
            return None
    
    def chat(self, message, model="deepseek-v3.2-thinking", timeout=100):
        """
        便捷的聊天方法，直接返回文本内容
        
        Args:
            message: 要发送的消息内容
            model: 使用的模型，默认gpt-4o
            timeout: 超时时间（秒），默认100
            
        Returns:
            str: 响应文本内容，失败时返回None
        """
        response = self.post(message, model, timeout)
        return self.get_response_text(response)
    
    def get_response_text(self, response):
        """
        从响应中提取文本内容
        
        Args:
            response: API响应对象
            
        Returns:
            响应文本内容
        """
        if response and hasattr(response, 'choices') and len(response.choices) > 0:
            return response.choices[0].message.content
        return None
    
    def postGoogle(self, message, model="gemini-3.1-flash-preview", thinking_level="high"):
        """
        使用Google Gemini发送请求（底层方法）
        
        Args:
            message: 要发送的消息内容
            model: 使用的模型，默认gemini-3.1-flash-preview
            thinking_level: 思考深度，可选 "off", "low", "medium", "high"
            
        Returns:
            API响应结果
        """
        if not self.google_client:
            print("Google Gemini客户端未初始化，请检查key.txt中的google_key")
            return None
        try:
            response = self.google_client.models.generate_content(
                model=model,
                contents=message,
                config=types.GenerateContentConfig(
                    thinking_config=types.ThinkingConfig(thinking_level=thinking_level)
                )
            )
            return response
        except Exception as e:
            print(f"Google Gemini请求失败: {e}")
            return None
    
    def chatGoogle(self, message, model="gemini-3.1-flash-preview", thinking_level="high"):
        """
        便捷的Google Gemini聊天方法，直接返回文本内容
        
        Args:
            message: 要发送的消息内容
            model: 使用的模型，默认gemini-3.1-flash-preview
            thinking_level: 思考深度，可选 "off", "low", "medium", "high"
            
        Returns:
            str: 响应文本内容，失败时返回None
        """
        response = self.postGoogle(message, model, thinking_level)
        if response and hasattr(response, 'text'):
            return response.text
        return None

if __name__ == "__main__":
    chat_client = CHAT()
    back_test = chat_client.chat('你好?')
    # 便捷调用方式 - 直接返回文本内容
    print(f"回复内容: {back_test}")
    print(f"回复内容: {chat_client.chatGoogle('你好?')}")
    # 或者使用底层post方法获取完整响应
    # response = chat_client.post("你好?")
    # text_content = chat_client.get_response_text(response)
    # print(f"回复内容: {text_content}")

    TTS().read_text(words=back_test)
