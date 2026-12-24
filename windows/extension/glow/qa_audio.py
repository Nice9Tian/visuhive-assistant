"""Low-volume disposable audio target; never changes system volume."""
import os
os.environ["PYGAME_HIDE_SUPPORT_PROMPT"] = "1"
import array
import json
import math
import sys
import pygame

pygame.mixer.init(frequency=22050, size=-16, channels=1, buffer=512)
pcm = array.array("h", (int(32767 * 0.04 * math.sin(2 * math.pi * 440 * i / 22050)) for i in range(22050)))
sound = pygame.mixer.Sound(buffer=pcm)
channel = None
print(json.dumps({"pid": os.getpid(), "phase": "ready"}), flush=True)
try:
    for line in sys.stdin:
        command = line.strip()
        if command == "play":
            channel = sound.play(loops=-1)
            if channel is None:
                raise RuntimeError("No audio channel")
        elif command == "pause":
            channel.pause()
        elif command == "resume":
            channel.unpause()
        elif command == "mute":
            channel.set_volume(0)
        elif command == "stop":
            channel.stop()
        elif command == "exit":
            break
        print(json.dumps({"phase": command}), flush=True)
finally:
    pygame.mixer.quit()
