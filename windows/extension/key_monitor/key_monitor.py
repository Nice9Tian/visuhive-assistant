import pyautogui
import keyboard
from screeninfo import get_monitors

def move_mouse_to_monitor(index):
    monitors = get_monitors()
    if index < len(monitors):
        target = monitors[index]
        # 计算该屏幕的中心点
        # target.x 和 target.y 是屏幕左上角在全局坐标系中的位置
        center_x = target.x + target.width // 2
        center_y = target.y + target.height // 2
        
        # 移动鼠标 (0表示立即移动，无动画)
        pyautogui.moveTo(center_x, center_y, duration=0)
        print(f"已将鼠标移至屏幕 {index + 1} 中心: ({center_x}, {center_y})")
    else:
        print(f"错误：未找到编号为 {index + 1} 的屏幕。")

# 注册快捷键
print("程序已启动。按下 Ctrl+F1 移至屏幕1，Ctrl+F2 移至屏幕2。按下 Esc 退出。")

keyboard.add_hotkey('ctrl+f1', lambda: move_mouse_to_monitor(0))
keyboard.add_hotkey('ctrl+f2', lambda: move_mouse_to_monitor(1))

# 保持程序运行
keyboard.wait()