"""A job process's own part in the job rules: it shows it is alive, and a render waits for its turn.

Operating system locks, so jobs started by Studio, a connector or the command line share the same turns,
and a killed job gives its own back."""
from contextlib import contextmanager
import ctypes
import hashlib
import os
from pathlib import Path
import threading
import time

BEAT_S = 2.0


def beat(path: Path) -> None:
    """Touch `path` for as long as this process lives."""
    def run() -> None:
        while True:
            try:
                path.touch()
            except OSError:
                pass
            time.sleep(BEAT_S)

    threading.Thread(target=run, daemon=True).start()


def _memory_bytes() -> int:
    if os.name != "nt":
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")

    class Status(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong), *((name, ctypes.c_ulonglong) for name in (
            "total", "available", "page_total", "page_available", "virtual_total", "virtual_available", "extended"))]

    status = Status(length=ctypes.sizeof(Status))
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        return 0
    return status.total


def render_slots() -> int:
    """Renders that may work at once: one for each 4 GB after the first 4, and no more than half the processors."""
    try:
        return max(1, int(os.environ["PAWMUSIC_RENDER_SLOTS"]))
    except (KeyError, ValueError):
        pass
    by_memory = (_memory_bytes() // 1024 ** 3 - 4) // 4
    return max(1, min(by_memory, (os.cpu_count() or 2) // 2))


def _try_lock(handle) -> bool:
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


@contextmanager
def _first_free(paths: list[Path], waiting):
    """Hold the first of these locks that comes free; closing the file gives it back."""
    handles = [path.open("a+b") for path in paths]
    try:
        told = False
        while not any(_try_lock(handle) for handle in handles):
            if not told:
                waiting()
                told = True
            time.sleep(0.25)
        yield
    finally:
        for handle in handles:
            handle.close()


@contextmanager
def render_turn(jobs: Path, song: str, tag: str, progress):
    """One render writes a song's tag at a time, and only as many renders work as the memory holds."""
    locks = jobs / "locks"
    locks.mkdir(parents=True, exist_ok=True)
    name = hashlib.sha1(f"{os.path.normcase(os.path.realpath(song))}\0{tag}".encode("utf-8")).hexdigest()[:16]
    with _first_free([locks / f"tag-{name}"], lambda: progress("Waiting for the render before this one to end")):
        with _first_free([locks / f"slot-{n}" for n in range(render_slots())], lambda: progress("Waiting for another render to finish")):
            yield
