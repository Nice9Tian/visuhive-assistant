# AI_Speaker.py
# AI语音助手相关功能模块

import configparser
import threading
import time
from datetime import datetime
import AIservice
import ai_client
from paths import user_data_dir


class _Stoppable(threading.Thread):
    """讲述线程共用的停止方式：立即停，或者渐弱后停。

    渐弱时不能马上把停止标志置上——播放循环一看到标志就 music.stop()，声音会被硬切。
    所以渐弱期间 should_stop() 仍是 False，让声音自然淡下去；快淡完时才变成 True，
    这样当前段放完后不会接着念下一段。
    """
    def __init__(self):
        super().__init__(daemon=True)
        self._stop_requested = False
        self._stop_at = None
        self.on_playing = None   # on_playing(bool)：真正出声 / 停声时调用（main.py 设，用来显示喇叭）

    def request_stop(self):
        self._stop_requested = True
        AIservice.TTS.stop_current_audio()

    def request_fade_stop(self, ms=600):
        if self._stop_requested or self._stop_at is not None:
            return
        self._stop_at = time.monotonic() + ms / 1000 * 0.9
        AIservice.TTS.fade_out_current_audio(ms)

    def should_stop(self):
        return self._stop_requested or (self._stop_at is not None and time.monotonic() >= self._stop_at)


class Say(_Stoppable):
    """把一段现成的话念出来（MCP 工具 speak 用），和 Welcome 一样可以被喇叭 / 讲述按钮停止。"""
    def __init__(self, text, on_finished=None, on_error=None):
        super().__init__()
        self.text = text
        self.on_finished = on_finished
        self.on_error = on_error or (lambda text: None)

    def run(self):
        try:
            AIservice.TTS().read_text(words=self.text, stop_checker=self.should_stop, on_playing=self.on_playing)
        except Exception as e:
            print(f"[讲述] 朗读出错: {e}")
            self.on_error(f"朗读出错：{e}")
        finally:
            if self.on_finished:
                self.on_finished(self)


class Welcome(_Stoppable):
    """
    欢迎语音播报线程
    在程序启动时自动执行，播报个性化的欢迎信息和今日工作概要

    q_list 需要提供 convert_to_llm_text(format_type)；
    on_finished(thread) 在线程结束时（无论成功、失败或被停止）调用。
    on_error(text) 在讲述没能进行时调用（AI 接口报错、回复格式不对），让界面提示用户。
    """
    def __init__(self, q_list, on_finished=None, on_error=None):
        super().__init__()
        self.q_list = q_list
        self.on_finished = on_finished
        self.on_error = on_error or (lambda text: None)

    def run(self):
        try:
            self._speak()
        finally:
            if self.on_finished:
                self.on_finished(self)

    def _speak(self):
        # 读取AI语音助手配置文件
        config = configparser.ConfigParser(interpolation=None)
        config.read('Prompt_config.ini', encoding='utf-8')

        # 获取配置参数
        fist_text = config['Welcome'].get('fistText', '')
        token_marker = config['Welcome'].get('tokenMarker', '%a%')
        default_welcome_audio = config['General'].get('defaultWelcomeAudio', 'welcome.mp3')

        try:
            if self.should_stop():
                return

            if fist_text:
                # 获取当前时间并替换时间标记
                current_time = datetime.now().strftime("%Y年%m月%d日 %H:%M")
                fist_text = fist_text.replace("%t%", current_time)

                # 获取表格数据并转换为LLM格式
                if self.q_list:
                    table_text = self.q_list.convert_to_llm_text("structured")
                else:
                    table_text = "表格数据不可用"

                # 构建完整的提示词
                full_prompt = f"{fist_text}\n\n{table_text}"

                # 调 AI 接口（配置 里设的地址和模型；没配置过时沿用 key.txt 和这里的 defaultModel）
                api_error = None
                try:
                    response = ai_client.complete(full_prompt)
                except ai_client.AiError as e:
                    response, api_error = None, str(e)

                if self.should_stop():
                    return

                if response:
                    # 提取标记内的内容
                    start_marker = token_marker
                    end_marker = token_marker

                    start_idx = response.find(start_marker)
                    if start_idx != -1:
                        start_idx += len(start_marker)
                        end_idx = response.find(end_marker, start_idx)
                        if end_idx != -1:
                            extracted_text = response[start_idx:end_idx].strip()
                            print(f"管家回复: {extracted_text}")

                            if self.should_stop():
                                return

                            # 使用TTS播放音频
                            AIservice.TTS().read_text(words=extracted_text, stop_checker=self.should_stop, on_playing=self.on_playing)
                            return

                print("CHAT回复为空或格式错误")
                if api_error:
                    self.on_error(f"AI 接口请求失败，没有讲述内容：{api_error}")
                else:
                    self.on_error(f"AI 回复里没有找到 {token_marker} 包裹的讲述内容")
            else:
                print("配置文件中未找到fistText")
                self.on_error("Prompt_config.ini 里没有 [Welcome] fistText，无法生成讲述")

        except Exception as e:
            print(f"Welcome线程执行出错: {e}")
            self.on_error(f"讲述出错：{e}")
            if self.should_stop():
                return
            # 出错时播放默认欢迎音频。*.mp3 不进仓库，代码目录里不会有它，所以放在用户数据目录；
            # 没放就跳过，不再抛一次找不到文件的异常
            audio = user_data_dir() / default_welcome_audio
            if audio.is_file():
                AIservice.TTS().play_audio(str(audio), stop_checker=self.should_stop, on_playing=self.on_playing)
            else:
                print(f"[讲述] 没有默认欢迎音频 {audio}，跳过")
