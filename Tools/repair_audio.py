"""The repair functions of the sound core (engine/paw-core.wasm).

A repair reads a whole recording (48 kHz, stereo) and writes a repaired copy, so
the export and Live both play the same printed file. What a repair removes is the
recording minus the copy. The recording is never written.
"""

from __future__ import annotations

import ctypes
import json
from typing import Any

import numpy as np

import core_host

S = core_host.RATE


class RepairCore:
    def __init__(self, core: core_host.Core | None = None):
        self.core = core or core_host.Core()

    @property
    def sha256(self) -> str:
        return self.core.sha256

    def _text(self) -> str:
        length = self.core.call("paw_repair_text_len")
        return ctypes.string_at(self.core._base() + self.core.call("paw_repair_text"), length).decode("utf-8")

    def describe(self) -> list[dict[str, Any]]:
        self.core.call("paw_repair_describe")
        return json.loads(self._text())

    def _buffer(self, audio: np.ndarray) -> tuple[int, int]:
        count = audio.size
        pointer = self.core.call("paw_repair_buffer", count)
        ctypes.memmove(self.core._base() + pointer, np.ascontiguousarray(audio, dtype=np.float32).ctypes.data, count * 4)
        return pointer, count

    def _step(self, step: dict[str, Any], audio: np.ndarray, reference: np.ndarray | None, write: bool):
        if audio.ndim != 2 or audio.shape[1] != 2:
            raise ValueError("A repair needs stereo audio, shaped (frames, 2).")
        data = json.dumps(step, allow_nan=False).encode("utf-8")
        spec = self.core.call("paw_alloc", len(data))
        ctypes.memmove(self.core._base() + spec, data, len(data))
        buffers = [self._buffer(audio)]
        other = self._buffer(reference) if reference is not None else (0, 0)
        out = (0, 0)
        try:
            if reference is not None:
                buffers.append(other)
            if write:
                count = audio.size
                out = (self.core.call("paw_repair_buffer", count), count)
                buffers.append(out)
            failed = self.core.call(
                "paw_repair", spec, len(data), buffers[0][0], len(audio),
                other[0], 0 if reference is None else len(reference), out[0],
            )
            if failed:
                raise ValueError(self._text())
            report = json.loads(self._text())
            result = None
            if write:
                raw = ctypes.string_at(self.core._base() + out[0], out[1] * 4)
                result = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).copy()
            return result, report
        finally:
            self.core.call("paw_free", spec, len(data))
            for pointer, count in buffers:
                self.core.call("paw_repair_buffer_free", pointer, count)

    def find(self, step: dict[str, Any], audio: np.ndarray, reference: np.ndarray | None = None) -> dict[str, Any]:
        """What the tool would change: {"marks": [...], "info": {...}}."""
        return self._step(step, audio, reference, False)[1]

    def run(self, step: dict[str, Any], audio: np.ndarray, reference: np.ndarray | None = None) -> tuple[np.ndarray, dict[str, Any]]:
        """The repaired copy of `audio` and the report."""
        return self._step(step, audio, reference, True)
