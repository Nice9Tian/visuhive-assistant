"""Bounded accelerated renderer target for native GPU telemetry validation."""
import os
os.environ["PYGAME_HIDE_SUPPORT_PROMPT"] = "1"
import json
import queue
import sys
import threading
import time
import pygame
from pygame._sdl2 import Window, Renderer, Texture

pygame.display.init()
window = Window("WinAuto GPU verification", size=(512, 384))
renderer = Renderer(window, accelerated=1, vsync=False)
surface = pygame.Surface((512, 384), pygame.SRCALPHA)
surface.fill((40, 56, 72, 100))
texture = Texture.from_surface(renderer, surface)
commands = queue.Queue()


def read_commands():
    for line in sys.stdin:
        commands.put(line.strip())
    commands.put("exit")


threading.Thread(target=read_commands, daemon=True).start()
print(json.dumps({"pid": os.getpid(), "phase": "idle"}), flush=True)
phase = "idle"
deadline = time.monotonic() + 40
try:
    while time.monotonic() < deadline:
        while not commands.empty():
            phase = commands.get_nowait()
            print(json.dumps({"phase": phase}), flush=True)
        if phase == "exit" or any(e.type == pygame.QUIT for e in pygame.event.get()):
            break
        if phase == "load":
            renderer.draw_color = (32, 43, 56, 255)
            renderer.clear()
            for _ in range(300):
                texture.draw()
            renderer.present()
            time.sleep(1 / 120)
        else:
            time.sleep(0.01)
finally:
    window.destroy()
    pygame.quit()
