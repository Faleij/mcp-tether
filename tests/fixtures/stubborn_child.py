"""A descendant that ignores SIGTERM/SIGHUP and never exits on its own."""

import os
import signal
import sys
import time

if "--setsid" in sys.argv:
    os.setsid()
signal.signal(signal.SIGTERM, signal.SIG_IGN)
signal.signal(signal.SIGHUP, signal.SIG_IGN)
while True:
    time.sleep(1)
