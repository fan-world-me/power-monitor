# Scans BLE for a JK-BMS and writes its MAC into .env (never prints the address).
# Run: python find-bms.py
import asyncio
import os

from bleak import BleakScanner

HERE = os.path.dirname(os.path.abspath(__file__))
ENV = os.path.join(HERE, ".env")


async def main():
    devices = await BleakScanner.discover(timeout=10.0)
    candidates = [
        d for d in devices
        if (d.name or "").lower().startswith(("jk", "bms", "jikong"))
    ]
    print("ble_devices=%d candidates=%d" % (len(devices), len(candidates)))
    if not candidates:
        for d in devices:
            print("name=%r" % (d.name or ""))
        print("BMS_FOUND=False")
        return

    mac = candidates[0].address
    with open(ENV, "r", encoding="ascii") as f:
        lines = f.read().splitlines()
    out = []
    done = False
    for line in lines:
        if line.strip().startswith("BMS_MAC_ADDRESS="):
            out.append("BMS_MAC_ADDRESS=" + mac)
            done = True
        else:
            out.append(line)
    if not done:
        out.append("BMS_MAC_ADDRESS=" + mac)
    with open(ENV, "w", encoding="ascii", newline="\n") as f:
        f.write("\n".join(out) + "\n")
    print("BMS_FOUND=True written_to_env=True")


if __name__ == "__main__":
    asyncio.run(main())
