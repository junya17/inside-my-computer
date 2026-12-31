"""Bounded, local resource-growth demo. No network, files or privilege changes."""
import os
import time


def main():
    buffers = []
    descriptors = []
    print(f"PID: {os.getpid()} — select this PID and start 5-second observation.", flush=True)
    try:
        time.sleep(15)
        for step in range(10):
            buffer = bytearray(4 * 1024**2)
            # Touch every 4 KiB so the allocation becomes resident.
            for offset in range(0, len(buffer), 4096):
                buffer[offset] = 1
            buffers.append(buffer)
            descriptors.extend(os.pipe())
            print(f"step {step+1}: {len(buffers)*4} MiB allocated; {len(descriptors)} pipe FDs", flush=True)
            time.sleep(5)
        print("Holding resources for 20 seconds, then releasing.", flush=True)
        time.sleep(20)
    finally:
        for fd in descriptors:
            os.close(fd)
        buffers.clear()
        print("Demo resources released.", flush=True)


if __name__ == "__main__":
    main()
