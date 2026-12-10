#!/usr/bin/env python3
"""Continuous LIVE streamer for the WHOOP strap.

Holds the BLE connection open, enables the 1 Hz realtime stream, and writes every
reading to the DB in real time (ble_hr + a `live_hr_now` marker the dashboard reads).
Auto-reconnects if the link drops. Creates .live.lock so the hourly collector skips
its own BLE connect while this is running (the strap bonds to one device at a time).

Run:  python live.py            # Ctrl-C to stop
Wear the strap for a real pulse; on the charger it reports a flat resting value.
"""
import asyncio, os, time, json, signal
import db, whoop, collector

LOCK = collector.LIVE_LOCK
_env_addr = collector.env_addr
_stop = False

def _cleanup(*a):
    global _stop; _stop = True

async def stream_once(c):
    addr = _env_addr() or await whoop.find()
    if not addr:
        print("strap not found"); return
    async with whoop.Whoop(addr) as w:
        print("LIVE connected:", addr)
        await w.init(); await asyncio.sleep(0.8)

        def _write_hr(hr, rr, rtc=None):
            try:
                now = time.time()
                if hr > 0:
                    c.execute("INSERT OR REPLACE INTO ble_hr(ts,hr,rr_ms) VALUES(?,?,?)",
                              (now, hr, " ".join(map(str, rr))))
                db.set_state(c, "live_hr_now", json.dumps({"hr": hr, "rr_ms": rr,
                                                           "ts": now, "rtc": rtc}))
                c.commit()
                print(f"\rLIVE  {hr:3d} bpm   RR {rr}      ", end="", flush=True)
            except Exception as ex:
                print("\nlive write error:", ex)

        def rt(r):
            _write_hr(r["hr"], [x for x in r["rr_ms"] if x], r["ts"])

        def on_ev(eid, inner):
            # event #32 (0x20): firmware ≥ h17 delivers realtime HR here instead of T_REALTIME
            # inner[3:] layout: [00][ts u32 LE][subsec u16][0x20][00 01 02][counter][hr][...]
            if eid == 0x20 and len(inner) >= 16:
                hr = inner[15]       # offset 12 in inner[3:] = offset 15 in inner
                if 30 <= hr <= 220:
                    _write_hr(hr, [])

        w.on_realtime = rt
        w.on_event = on_ev
        await w.hr_broadcast(True)
        await w.realtime(True)
        keepalive = 0
        while not _stop and w.client.is_connected:
            await asyncio.sleep(1)
            keepalive += 1
            if keepalive % 20 == 0:   # re-arm before the strap auto-disables realtime at ~30s
                await w.realtime(True)
        try:
            await w.realtime(False)
        except Exception:
            pass

async def main():
    signal.signal(signal.SIGINT, _cleanup)
    signal.signal(signal.SIGTERM, _cleanup)
    holder = collector.lock_holder()
    if holder:
        print(f"the strap is already held by pid {holder} (daemon.py streams live on its own) — not starting")
        return
    with open(LOCK, "w") as f:
        f.write(str(os.getpid()))
    c = db.connect()
    try:
        while not _stop:
            try:
                await stream_once(c)
            except Exception as ex:
                print(f"\nlink error, reconnecting in 5s: {ex}")
            if not _stop:
                db.set_state(c, "live_hr_now", json.dumps({"hr": None, "ts": time.time()}))
                await asyncio.sleep(5)
    finally:
        c.close()
        try:
            os.remove(LOCK)
        except OSError:
            pass
        print("\nLIVE stopped.")

if __name__ == "__main__":
    asyncio.run(main())
