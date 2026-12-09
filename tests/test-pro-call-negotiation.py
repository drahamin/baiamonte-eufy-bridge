"""Protocol fixtures for full SDP and the accepted-call/relay sequence."""
import ast
import asyncio
import json
import re
from pathlib import Path
from types import SimpleNamespace
import pytest

PATH = Path(__file__).parents[1] / "eufy-mega-ws/pro-events/pro_event_helper.py"
TREE = ast.parse(PATH.read_text())

def namespace():
    ns = {"Any": object, "json": json, "re": re, "RTCIceServer": lambda **kw: SimpleNamespace(**kw)}
    names = {"offer_sdp", "pro_offer_sdp", "pro_turn_servers", "pro_application_section", "pro_call_info"}
    nodes = [n for n in TREE.body if isinstance(n, ast.FunctionDef) and n.name in names]
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(PATH), "exec"), ns)
    return ns

FULL = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:audio\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:commands\r\na=setup:actpass\r\na=fingerprint:sha-256 AA:BB\r\n"

def test_full_offer_keeps_fingerprint_and_application_mid():
    ns = namespace()
    offer, full = ns["pro_offer_sdp"](FULL)
    assert full and "a=fingerprint:sha-256 AA:BB" in offer
    assert "a=setup:passive" in offer
    assert ns["pro_application_section"](offer) == ("commands", 1)


def test_compact_offer_remains_supported_and_oversized_offer_rejected():
    ns = namespace()
    value = {"ice": {"ufrag": "abc", "pwd": "password", "fingerprint": "AABB"}, "setup": "actpass"}
    offer, full = ns["pro_offer_sdp"](json.dumps(value))
    assert not full and "a=ice-ufrag:abc" in offer
    with pytest.raises(ValueError):
        ns["pro_offer_sdp"]("v=0" + "x" * 65536)
    with pytest.raises(ValueError):
        ns["pro_offer_sdp"]({"ice": "invalid"})


def test_relay_grant_is_bounded_and_never_accepts_uri_injection():
    ns = namespace()
    grant = {"turn_user": "user", "turn_password": "secret", "turn_addr": "relay.example.com", "turn_port": 3478}
    servers = ns["pro_turn_servers"](grant)
    assert len(servers) == 1
    assert servers[0].urls == ["turn:relay.example.com:3478?transport=udp", "turn:relay.example.com:3478?transport=tcp"]
    retry = ns["pro_turn_servers"](grant, prefer_tcp=True)
    assert retry[0].urls == list(reversed(servers[0].urls))
    from aiortc.rtcicetransport import connection_kwargs
    from aiortc import RTCIceServer
    selected = connection_kwargs([RTCIceServer(retry[0].urls, retry[0].username, retry[0].credential)])
    assert selected["turn_transport"] == "tcp"
    for changes in [{"turn_addr": "relay.example.com/path"}, {"turn_port": True}, {"turn_password": "x" * 1025}]:
        assert ns["pro_turn_servers"]({**grant, **changes}) == []


def test_acceptance_is_acknowledged_before_the_hub_offers():
    async def exercise():
        sent = []
        grant = {"turn_user": "user", "turn_password": "secret", "turn_addr": "relay.example.com", "turn_port": 3478}
        messages = [({"action": 3, "dataType": "call"}, {"status": 100, "turn": grant}),
                    ({"action": 3, "dataType": "call"}, {"status": 200})]
        class Socket:
            def __aiter__(self): return self
            async def __anext__(self):
                if not messages: raise StopAsyncIteration
                if len(messages) == 1:
                    assert rtc_config.iceServers
                return messages.pop(0)
        class Signalling:
            async def action(self, kind, data): sent.append(kind)
        rtc_config = SimpleNamespace(iceServers=[])
        ns = namespace()
        ns.update(websocket=Socket(), parse_signal=lambda raw: raw, command_open=False, signalling_mode="call",
                  rtc_config=rtc_config, prefer_tcp_relay=False, signal=Signalling(), collector=SimpleNamespace(done=asyncio.Event(), error=None), log=lambda _: None)
        node = next(n for n in ast.walk(TREE) if isinstance(n, ast.AsyncFunctionDef) and n.name == "receive_signals")
        wrapper = ast.parse("async def receiver_scope():\n answered=False\n heartbeat=None\n signalling_authorized=relay_granted=offer_received=answer_sent=False\n").body[0]
        wrapper.body.extend([node, ast.parse("await receive_signals()").body[0]])
        ast.fix_missing_locations(wrapper)
        exec(compile(ast.Module(body=[wrapper], type_ignores=[]), str(PATH), "exec"), ns)
        await ns["receiver_scope"]()
        assert sent == ["ack"]
        assert rtc_config.iceServers[0].username == "user"
    asyncio.run(exercise())


def test_pro_call_info_accepts_full_and_compact_envelopes():
    info = namespace()["pro_call_info"]
    assert info({"sdp": FULL}) == (FULL, None)
    assert info({"format": "SDP", "value": {"ice": {}}}) == ({"ice": {}}, None)
    assert info({"format": "CANDIDATE", "value": "candidate:one"}) == (None, "candidate:one")
    assert info({"candidate": "candidate:two"}) == (None, "candidate:two")
    assert info({"status": 100}) == (None, None)


def test_c31_retry_switches_exchange_only_before_dispatch():
    async def exercise():
        calls = []
        async def run(config, *, signalling_mode):
            calls.append(signalling_mode)
            assert config.get("_c31TcpRelay", False) is (len(calls) == 2)
            if len(calls) == 1:
                raise ns["C31ConnectionUnavailable"]("relay granted")
            return {"snapshot": "verified"}
        async def recover_delay(seconds):
            assert seconds == 1

        ns = {"run": run, "asyncio": SimpleNamespace(sleep=recover_delay)}
        names = {"run_c31_snapshot", "C31ConnectionUnavailable"}
        nodes = [node for node in TREE.body if getattr(node, "name", None) in names]
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(PATH), "exec"), ns)
        assert await ns["run_c31_snapshot"]({}, "call") == {"snapshot": "verified"}
        assert calls == ["call", "scall"]

        async def no_media(config, *, signalling_mode):
            calls.append(signalling_mode)
            raise RuntimeError("media did not arrive after start")
        ns["run"] = no_media
        calls.clear()
        with pytest.raises(RuntimeError, match="media did not arrive"):
            await ns["run_c31_snapshot"]({}, "call")
        assert calls == ["call"]
    asyncio.run(exercise())


@pytest.mark.parametrize("has_offer", [False, True])
def test_relay_timeout_without_dispatch_can_retry_both_connection_stages(has_offer):
    async def exercise():
        async def expire(awaitable, *, timeout):
            assert timeout == 12
            awaitable.close()
            raise asyncio.TimeoutError
        ns = {"asyncio": SimpleNamespace(wait_for=expire, TimeoutError=asyncio.TimeoutError)}
        names = {"wait_for_c31_connection", "C31ConnectionUnavailable"}
        nodes = [node for node in TREE.body if getattr(node, "name", None) in names]
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(PATH), "exec"), ns)
        done = asyncio.Event()
        collector = SimpleNamespace(done=done, start_sent=False)
        reason = "command channel" if has_offer else "session offer"
        with pytest.raises(ns["C31ConnectionUnavailable"], match=reason):
            await ns["wait_for_c31_connection"](collector, lambda: has_offer, lambda: True)
        collector.start_sent = True
        done.set()
        await ns["wait_for_c31_connection"](collector, lambda: has_offer, lambda: True)
    asyncio.run(exercise())
