"""One disposable visible window for attached-window resource acceptance.

stdin: idle, cpu, gpu, audio, pause, mute, exit. JSON acknowledgements on stdout.
All workload, memory and audio changes are confined to this process.
"""
import os
os.environ["PYGAME_HIDE_SUPPORT_PROMPT"] = "1"
import array
import gc
import json
import math
import queue
import sys
import threading
import time
import pygame
from pygame._sdl2 import Window, Renderer, Texture

commands = queue.Queue()
cpu_active = threading.Event()
stopping = threading.Event()


def input_loop():
    for line in sys.stdin:
        commands.put(line.strip())
    commands.put("exit")


def cpu_loop():
    value = 1
    while not stopping.is_set():
        if cpu_active.is_set():
            for _ in range(20000):
                value = (value * 13 + 7) % 104729
        else:
            time.sleep(0.01)


pygame.display.init()
pygame.font.init()
pygame.mixer.init(frequency=22050, size=-16, channels=1, buffer=512)
window = Window("Astra resource verification", size=(512, 320))
renderer = Renderer(window, accelerated=1, vsync=False)
base = pygame.Surface((512, 320), pygame.SRCALPHA)
base.fill((35, 48, 65, 255))
font = pygame.font.Font(None, 30)
small = pygame.font.Font(None, 22)
base.blit(font.render("Astra resource verification", True, (228, 237, 246)), (24, 28))
base.blit(small.render("Disposable test window - no account data", True, (166, 184, 202)), (24, 70))
texture = Texture.from_surface(renderer, base)
pcm = array.array("h", (int(32767 * .04 * math.sin(2 * math.pi * 440 * i / 22050)) for i in range(22050)))
sound = pygame.mixer.Sound(buffer=pcm)
channel = None
allocation = None
phase = "idle"
threading.Thread(target=input_loop, daemon=True).start()
threading.Thread(target=cpu_loop, daemon=True).start()
deadline = time.monotonic() + 900


def draw_label():
    surface = base.copy()
    surface.blit(font.render("Phase: " + phase, True, (149, 224, 190)), (24, 130))
    return Texture.from_surface(renderer, surface)


label = draw_label()
print(json.dumps({"pid": os.getpid(), "phase": phase}), flush=True)
try:
    while time.monotonic() < deadline:
        while not commands.empty():
            command = commands.get_nowait()
            if command not in {"idle", "cpu", "gpu", "audio", "pause", "mute", "exit"}:
                print(json.dumps({"error": "unknown-command"}), flush=True)
                continue
            cpu_active.clear()
            allocation = None
            gc.collect()
            if channel and command not in {"pause", "mute"}:
                channel.stop()
            phase = command
            if command == "cpu":
                allocation = bytearray(128 * 1024 * 1024)
                cpu_active.set()
            elif command == "audio":
                channel = sound.play(loops=-1)
            elif command == "pause" and channel:
                channel.pause()
            elif command == "mute" and channel:
                channel.set_volume(0)
            label = draw_label()
            print(json.dumps({"pid": os.getpid(), "phase": phase}), flush=True)
        if phase == "exit" or any(event.type == pygame.QUIT for event in pygame.event.get()):
            break
        renderer.draw_color = (35, 48, 65, 255)
        renderer.clear()
        if phase == "gpu":
            for _ in range(300):
                texture.draw()
        label.draw()
        renderer.present()
        time.sleep(1 / 120 if phase == "gpu" else .1)
finally:
    stopping.set()
    window.destroy()
    pygame.quit()
