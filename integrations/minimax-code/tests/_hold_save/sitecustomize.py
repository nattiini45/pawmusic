# Test fixture: while PAWM_TEST_HOLD is set, the engine's project.save_song in this process writes
# <PAWM_TEST_HOLD>.ready after the edit has read the song, then waits for <PAWM_TEST_HOLD>.go before saving.
# With PAWM_TEST_HOLD_AT=reply it saves at once and waits after the song's write lock is released instead.
import contextlib
import importlib.abc
import importlib.util
import os
import sys
import time

HOLD = os.environ.get("PAWM_TEST_HOLD")
AT = os.environ.get("PAWM_TEST_HOLD_AT", "save")


def _wait():
    with open(HOLD + ".ready", "w", encoding="utf-8") as marker:
        marker.write(str(os.getpid()))
    deadline = time.monotonic() + 30
    while not os.path.exists(HOLD + ".go") and time.monotonic() < deadline:
        time.sleep(0.005)


class _Hold(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path, target=None):
        if name != "project" and not name.endswith(".project"):
            return None
        sys.meta_path.remove(self)
        try:
            spec = importlib.util.find_spec(name)
        finally:
            sys.meta_path.insert(0, self)
        if spec is None or spec.loader is None:
            return spec
        load = spec.loader.exec_module

        def exec_module(module):
            load(module)
            if AT == "reply":
                edit = module.song_edit
                depth = [0]

                @contextlib.contextmanager
                def released(*args, **kwargs):
                    depth[0] += 1
                    try:
                        with edit(*args, **kwargs) as root:
                            yield root
                    finally:
                        depth[0] -= 1
                    if depth[0] == 0:
                        _wait()

                module.song_edit = released
                return
            save = module.save_song

            def held(*args, **kwargs):
                _wait()
                return save(*args, **kwargs)

            module.save_song = held

        spec.loader.exec_module = exec_module
        return spec


if HOLD:
    sys.meta_path.insert(0, _Hold())
