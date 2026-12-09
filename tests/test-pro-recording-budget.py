import importlib.util
from pathlib import Path
import pytest
ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("budget_recording", ROOT/"eufy-mega-ws/pro-events/pro_recording.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def test_software_decode_allows_long_recording_validation_but_remains_bounded(monkeypatch):
    import time
    from itertools import chain, repeat
    raw = (ROOT/'eufy-mega-ws/pro-events/fixtures/pro-still.hevc').read_bytes()
    ticks = chain([0], repeat(35))
    with monkeypatch.context() as scoped:
        scoped.setattr(time, 'monotonic', lambda: next(ticks))
        assert mod.validate_recording(raw, 'hevc', 3, 3) == 3
    with monkeypatch.context() as scoped:
        ticks = chain([0], repeat(46))
        scoped.setattr(time, 'monotonic', lambda: next(ticks))
        with pytest.raises(mod.RecordingDecodeError) as rejected:
            mod.validate_recording(raw, 'hevc', 3, 3)
    assert rejected.value.code == 4
