"""Disposable telemetry target. Commands affect only this process."""
import gc
import json
import os
import sys
import threading
import time

busy = threading.Event()
stopped = threading.Event()
allocation = None


def compute():
    value = 1
    while not stopped.is_set():
        if busy.is_set():
            for _ in range(20000):
                value = (value * 13 + 7) % 104729
        else:
            time.sleep(0.01)


threading.Thread(target=compute, daemon=True).start()
print(json.dumps({"pid": os.getpid(), "phase": "idle"}), flush=True)
for line in sys.stdin:
    command = line.strip()
    if command == "load":
        allocation = bytearray(128 * 1024 * 1024)
        busy.set()
    elif command == "idle":
        busy.clear()
        allocation = None
        gc.collect()
    elif command == "exit":
        stopped.set()
        break
    print(json.dumps({"phase": command}), flush=True)
