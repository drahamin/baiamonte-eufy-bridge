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
    ticks = chain([0], repeat(46))
    with monkeypatch.context() as scoped:
        scoped.setattr(time, 'monotonic', lambda: next(ticks))
        assert mod.validate_recording(raw, 'hevc', 3, 3) == 3
    with monkeypatch.context() as scoped:
        ticks = chain([0], repeat(61))
        scoped.setattr(time, 'monotonic', lambda: next(ticks))
        with pytest.raises(mod.RecordingDecodeError) as rejected:
            mod.validate_recording(raw, 'hevc', 3, 3)
    assert rejected.value.code == 6


@pytest.mark.parametrize("kind", ["transport", "validation", "inner"])
def test_web_recording_reports_only_its_own_deadline(kind):
    import ast
    import asyncio
    from contextvars import ContextVar

    path = ROOT / "eufy-mega-ws/pro-events/pro_event_helper.py"
    source = ast.parse(path.read_text())
    fn = next(node for node in source.body if isinstance(node, ast.AsyncFunctionDef)
              and node.name == "run_web_recording")
    deadline = ContextVar("test_web_recording_deadline", default=None)
    logs = []

    async def run(_config):
        if kind == "inner":
            raise TimeoutError("independent I/O deadline")
        if kind == "validation":
            deadline.get().reschedule(asyncio.get_running_loop().time() - 1)
        await asyncio.Future()

    test_namespace = {"Any": object, "asyncio": asyncio,
                      "_web_recording_deadline": deadline, "WEB_RECORDING_TRANSPORT_SECONDS": 0,
                      "log": logs.append, "run_with_native": run}
    exec(compile(ast.Module(body=[fn], type_ignores=[]), str(path), "exec"), test_namespace)

    with pytest.raises(TimeoutError):
        asyncio.run(test_namespace["run_web_recording"]({}))

    assert logs == ([] if kind == "inner" else [f"Pro recording deadline expired: {kind}"])
    assert deadline.get() is None



def test_recording_oracle_separates_portal_rejection_from_delivered_frames():
    import ast
    import asyncio
    import base64
    import json
    from types import SimpleNamespace

    source = ROOT / "eufy-mega-ws/pro-events/pro_event_helper.py"
    tree = ast.parse(source.read_text())
    node = next(item for item in tree.body if isinstance(item, ast.ClassDef) and item.name == "Oracle")
    logs = []
    namespace = {"asyncio": asyncio, "base64": base64, "json": json, "log": logs.append}
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)

    async def exercise():
        oracle = namespace["Oracle"](recording=True)
        commands = (1300, 1301, 1302, 1303, 65535)
        payloads = [b"XZYH" + code.to_bytes(2, "little") + bytes(10) for code in commands]

        async def stdout():
            for message in (
                {"event": "frame", "link": 1, "data": "Y29udHJvbA=="},
                {"event": "receiver_packet_unsent", "size": 24},
                {"event": "frame", "link": 4, "data": "cGxheWJhY2s="},
                *({"event": "frame", "link": 4, "data": base64.b64encode(payload).decode()}
                  for payload in payloads),
                {"event": "frame", "link": 5, "data": base64.b64encode(payloads[0]).decode()},
                {"event": "timer_error", "name": "IgnoredVendorText"},
                {"event": "timer_tick"},
                {"event": "timer_error"},
                {"event": "playback_frame_rejected"},
                {"event": "receiver_packet_unsent", "size": 100000},
                {"event": "receiver_packet_unsent", "size": None},
                {"event": "error", "message": "sample private worker text"},
            ):
                yield json.dumps(message)
        packets_written = []
        oracle.process = SimpleNamespace(stdout=stdout(), stdin=SimpleNamespace(write=packets_written.append))
        oracle.receive(b"PTCSfixture")
        assert len(packets_written) == 1
        assert oracle.input_packets == 1
        assert oracle.input_bytes == 11
        await oracle._read_stdout()
        assert oracle.output_frames == 8
        assert oracle.output_bytes == 111
        assert oracle.timer_errors == 2
        assert oracle.timer_tick_confirmed
        assert oracle.link_commands == {
            "oracle_link_1_cmd_invalid": 1, "oracle_link_4_cmd_invalid": 1,
            **{f"oracle_link_4_cmd_{command}": 1 for command in (1300, 1301, 1302, 1303, "other")},
            "oracle_link_5_cmd_1300": 1,
        }
        assert oracle.playback_frames == 6
        assert oracle.playback_commands == {
            "1300": 1, "1301": 1, "1302": 1, "1303": 1, "other": 1, "invalid": 1,
        }
        assert oracle.playback_frames_rejected == 1
        assert oracle.receiver_packets_unsent == 2
        assert oracle.receiver_packet_bytes_unsent == 65560
        assert oracle.receiver_packets_before_last_playback == 1
        assert oracle.framing_errors == 1
        assert oracle.frames.get_nowait() == (1, b"control")
        assert oracle.frames.get_nowait() == (4, b"playback")
        assert [oracle.frames.get_nowait() for _ in payloads] == [(4, payload) for payload in payloads]
        assert oracle.frames.get_nowait() == (5, payloads[0])

    asyncio.run(exercise())
    assert logs == ["SCTP framing rejected a packet"]
