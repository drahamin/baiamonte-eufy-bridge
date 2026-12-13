"""Protocol fixtures for full SDP and the accepted-call/relay sequence."""
import ast
import asyncio
from contextvars import ContextVar
import ipaddress
import json
import re
from pathlib import Path
from types import SimpleNamespace
import pytest

PATH = Path(__file__).parents[1] / "eufy-mega-ws/pro-events/pro_event_helper.py"
TREE = ast.parse(PATH.read_text())

def namespace():
    def candidate_from_sdp(value):
        _, component, protocol, _, ip, port, typ, kind, *_ = value.split()
        assert typ == "typ"
        return SimpleNamespace(component=int(component), protocol=protocol, ip=ip, port=int(port), type=kind)

    ns = {"Any": object, "json": json, "re": re, "ipaddress": ipaddress,
          "RECORDING_REMOTE_TYPES": ("host", "srflx", "prflx", "relay"),
          "ICE_CANDIDATE_TYPE": {"host": 1, "srflx": 2, "prflx": 3, "relay": 4},
          "candidate_from_sdp": candidate_from_sdp, "RTCIceServer": lambda **kw: SimpleNamespace(**kw)}
    names = {"offer_sdp", "pro_offer_sdp", "pro_turn_servers", "pro_application_section", "pro_call_info", "compact_answer_setup", "recording_transport_counts", "recording_relay_sdp", "recording_relay_remote", "require_local_relay", "selected_datachannel_pair", "snapshot_dtls_retry_allowed"}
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


def test_saved_offer_and_compact_answer_preserve_dtls_roles():
    ns = namespace()
    for role in ("actpass", "active", "passive"):
        offer = FULL.replace("a=setup:actpass", "a=setup:" + role)
        assert ns["pro_offer_sdp"](offer, preserve_setup=True) == (offer, True)
    for role in ("active", "passive"):
        answer = FULL.replace("a=setup:actpass", "a=setup:" + role)
        assert ns["compact_answer_setup"](answer) == role
    with pytest.raises(ValueError, match="concrete DTLS role"):
        ns["compact_answer_setup"](FULL)


def test_compact_offer_remains_supported_and_oversized_offer_rejected():
    ns = namespace()
    value = {"ice": {"ufrag": "abc", "pwd": "password", "fingerprint": "AABB"}, "setup": "actpass"}
    offer, full = ns["pro_offer_sdp"](json.dumps(value))
    assert not full and "a=ice-ufrag:abc" in offer
    with pytest.raises(ValueError):
        ns["pro_offer_sdp"]("v=0" + "x" * 65536)
    with pytest.raises(ValueError):
        ns["pro_offer_sdp"]({"ice": "invalid"})


def test_t8173_compact_offer_keeps_candidates_and_pins_portal_dtls_role():
    parse = namespace()["pro_offer_sdp"]
    valid = "candidate:turn 1 UDP 1 192.0.2.10 3478 typ relay"
    invalid = "candidate:bad\r\na=setup:active"
    value = {"ice": {"ufrag": "abc", "pwd": "password", "fingerprint": "AABB"},
             "setup": "actpass", "candidate": [valid, invalid]}
    unchanged, _ = parse(value)
    still, full = parse(value, portal_still=True)
    assert not full
    assert still == unchanged.replace("a=setup:actpass", "a=setup:passive") + f"a={valid}\r\n"
    with pytest.raises(ValueError, match="fingerprint type"):
        parse({**value, "ice": {**value["ice"], "fingerprint_type": "sha-1"}}, portal_still=True)


def test_relay_grant_is_bounded_and_never_accepts_uri_injection():
    ns = namespace()
    grant = {"turn_user": "user", "turn_password": "secret", "turn_addr": "relay.example.com", "turn_port": 3478}
    servers = ns["pro_turn_servers"](grant)
    assert len(servers) == 1
    assert servers[0].urls == ["turn:relay.example.com:3478?transport=udp", "turn:relay.example.com:3478?transport=tcp"]
    retry = ns["pro_turn_servers"](grant, prefer_tcp=True)
    assert retry[0].urls == list(reversed(servers[0].urls))
    for changes in [{"turn_addr": "relay.example.com/path"}, {"turn_port": True}, {"turn_password": "x" * 1025}]:
        assert ns["pro_turn_servers"]({**grant, **changes}) == []


@pytest.mark.parametrize("grant_status", [100, 200])
def test_acceptance_is_acknowledged_before_the_hub_offers(grant_status):
    async def exercise():
        sent = []
        grant = {"turn_user": "user", "turn_password": "secret", "turn_addr": "relay.example.com", "turn_port": 3478}
        messages = [({"action": 3, "dataType": "call"}, {"status": status, **({"turn": grant} if status == grant_status else {})})
                    for status in (100, 200)]
        class Socket:
            def __aiter__(self): return self
            async def __anext__(self):
                if not messages: raise StopAsyncIteration
                if len(messages) == 1 and grant_status == 100:
                    assert rtc_config.iceServers
                return messages.pop(0)
        class Signalling:
            async def action(self, kind, data): sent.append(kind)
        rtc_config = SimpleNamespace(iceServers=[])
        ns = namespace()
        ns.update(websocket=Socket(), parse_signal=lambda raw: raw, command_open=False, signalling_mode="call",
                  rtc_config=rtc_config, prefer_tcp_relay=False, signal=Signalling(), collector=SimpleNamespace(done=asyncio.Event(), error=None), log=lambda _: None)
        node = next(n for n in ast.walk(TREE) if isinstance(n, ast.AsyncFunctionDef) and n.name == "receive_signals")
        wrapper = ast.parse("async def receiver_scope():\n answered=remote_hangup=False\n answer_task=None\n remote_inline_candidates=0\n offer_full_sdp=False\n signalling_authorized=relay_granted=offer_received=answer_sent=False\n").body[0]
        wrapper.body.extend([node, ast.parse("await receive_signals()").body[0]])
        ast.fix_missing_locations(wrapper)
        exec(compile(ast.Module(body=[wrapper], type_ignores=[]), str(PATH), "exec"), ns)
        await ns["receiver_scope"]()
        assert sent == ["ack"]
        assert rtc_config.iceServers[0].username == "user"
    asyncio.run(exercise())


@pytest.mark.parametrize("matching", [False, True])
def test_recording_call_releases_only_its_own_hangup_before_dispatch(matching):
    async def exercise():
        async def messages():
            yield ({"action": 3, "dataType": "hangup", "sn": "test-hub",
                    "sessionId": "owned" if matching else "other"}, {})

        class RecordingCollector:
            start_sent = False
            done = asyncio.Event()
            error = None

        collector = RecordingCollector()
        ns = namespace()
        ns.update(websocket=messages(), parse_signal=lambda raw: raw, command_open=False,
                  signalling_mode="call", signal=SimpleNamespace(session_id="owned", station_serial="test-hub"),
                  collector=collector, RecordingCollector=RecordingCollector,
                  RecordingConnectionUnavailable=ConnectionError, log=lambda _: None)
        node = next(n for n in ast.walk(TREE) if isinstance(n, ast.AsyncFunctionDef)
                    and n.name == "receive_signals")
        wrapper = ast.parse(
            "async def receiver_scope():\n answered = remote_hangup = False\n"
            " answer_task = None\n remote_inline_candidates = 0\n offer_full_sdp=False\n signalling_authorized = relay_granted = offer_received = False\n"
        ).body[0]
        wrapper.body.extend([node, ast.parse("await receive_signals()").body[0]])
        ast.fix_missing_locations(wrapper)
        exec(compile(ast.Module(body=[wrapper], type_ignores=[]), str(PATH), "exec"), ns)
        await ns["receiver_scope"]()
        assert collector.done.is_set() is matching
        assert isinstance(collector.error, ConnectionError) is matching

    asyncio.run(exercise())


@pytest.mark.parametrize("snapshot", [False, True])
def test_recording_and_t8173_still_consume_trickle_candidates_while_local_ice_gathers(snapshot):
    async def exercise():
        gathering = asyncio.Event()
        remote_trickled = asyncio.Event()
        received = []
        offers = []
        relay_policy = []
        early = "candidate:before-offer"
        bundled = "candidate:with-offer"
        late = "candidate:during-gathering"

        async def messages():
            header = {"action": 3, "dataType": "info"}
            yield header, {"candidate": early}
            yield header, {"sdp": FULL, "candidate": bundled}
            await gathering.wait()
            yield header, {"candidate": late}

        async def add_candidate(value):
            received.append(value)
            if value == late:
                remote_trickled.set()

        async def complete_answer(answer, full):
            offers.append((answer, full))
            gathering.set()
            await remote_trickled.wait()

        class Peer:
            remoteDescription = None

            async def setRemoteDescription(self, description):
                self.remoteDescription = description

            def createDataChannel(self, label):
                return label

            async def createAnswer(self):
                return "local-answer"

        class RecordingCollector:
            pass

        class SnapshotCollector:
            pass

        ns = namespace()
        ns.update(
            websocket=messages(), parse_signal=lambda raw: raw, signalling_mode="call",
            log=lambda _: None, peer=Peer(), remote_description={}, pending_candidates=[],
            channels={}, attach=lambda _: None, RTCSessionDescription=SimpleNamespace,
            RecordingCollector=RecordingCollector, SnapshotCollector=SnapshotCollector,
            collector=SnapshotCollector() if snapshot else RecordingCollector(), prefer_tcp_relay=False,
            t8173_still=snapshot, recording_remote_counts={}, require_local_relay=lambda _: relay_policy.append(True),
            asyncio=asyncio, add_candidate=add_candidate, complete_answer=complete_answer,
            answer_finished=lambda _: None,
        )
        node = next(n for n in ast.walk(TREE) if isinstance(n, ast.AsyncFunctionDef)
                    and n.name == "receive_signals")
        wrapper = ast.parse(
            "async def receiver_scope():\n"
            " answered=remote_hangup=False\n answer_task=None\n remote_inline_candidates=0\n offer_full_sdp=False\n"
            " signalling_authorized=offer_received=False\n relay_granted=t8173_still\n"
        ).body[0]
        wrapper.body.extend([node, *ast.parse("await receive_signals()\nreturn answer_task").body])
        ast.fix_missing_locations(wrapper)
        exec(compile(ast.Module(body=[wrapper], type_ignores=[]), str(PATH), "exec"), ns)
        answer_task = await asyncio.wait_for(ns["receiver_scope"](), 2)
        await asyncio.wait_for(answer_task, 2)
        assert received == [early, bundled, late]
        assert offers == [("local-answer", True)]
        assert relay_policy == ([True] if snapshot else [])

    asyncio.run(exercise())


def test_t8173_relay_policy_on_actual_aiortc_disables_unrelayed_candidates():
    aiortc = pytest.importorskip("aiortc")
    aioice = pytest.importorskip("aioice")

    async def exercise():
        peer = aiortc.RTCPeerConnection(aiortc.RTCConfiguration(iceServers=[]))
        try:
            peer.createDataChannel("snapshot")
            ns = namespace()
            ns["TransportPolicy"] = aioice.TransportPolicy
            ns["require_local_relay"](peer)
            await peer.setLocalDescription(await peer.createOffer())
            assert peer.sctp.transport.transport.iceGatherer.getLocalCandidates() == []
            assert ns["selected_datachannel_pair"](peer) == (0, 0)
        finally:
            await peer.close()

    asyncio.run(exercise())


def test_selected_datachannel_pair_uses_only_nominated_types():
    select = namespace()["selected_datachannel_pair"]
    nominated = {}
    gatherer = SimpleNamespace(_connection=SimpleNamespace(_nominated=nominated))
    dtls = SimpleNamespace(transport=SimpleNamespace(iceGatherer=gatherer))
    peer = SimpleNamespace(sctp=SimpleNamespace(transport=dtls))
    assert select(peer) == (0, 0)
    nominated[1] = SimpleNamespace(
        local_candidate=SimpleNamespace(type="relay", address="PRIVATE"),
        remote_candidate=SimpleNamespace(type="host", address="PRIVATE"),
    )
    assert select(peer) == (4, 1)
    nominated[1].remote_candidate.type = "not-an-ice-type"
    assert select(peer) == (4, 0)


@pytest.mark.parametrize("start_sent, local_type, changed, expected", [
    (False, 4, {}, True),
    (True, 4, {}, False),
    (False, 1, {}, False),
    (False, 0, {}, False),
    (False, 4, {"dtls_failed": 0}, False),
    (False, 4, {"dtls_role_client": 0}, False),
    (False, 4, {"dtls_fatal_alert_read": 40}, False),
    (False, 4, {"dtls_fingerprint_rejected": 1}, False),
])
def test_still_dtls_retry_is_exactly_a_relay_client_decode_alert(start_sent, local_type, changed, expected):
    allowed = namespace()["snapshot_dtls_retry_allowed"]
    counts = {"dtls_failed": 1, "dtls_role_client": 1, "dtls_fatal_alert_read": 50, "dtls_fingerprint_rejected": 0}
    assert allowed(start_sent, local_type, {**counts, **changed}) is expected


@pytest.mark.parametrize("use_tcp_first", [False, True])
@pytest.mark.parametrize("retry_fails", [False, True])
def test_still_dtls_retry_keeps_the_same_route_and_is_bounded(use_tcp_first, retry_fails):
    async def exercise():
        calls = []
        async def run(config, *, signalling_mode):
            calls.append((signalling_mode, bool(config.get("_c31TcpRelay")), ns["_pro_dtls12"].get()))
            if len(calls) == 1 and use_tcp_first:
                raise ns["C31ConnectionUnavailable"]("initial offer timed out")
            if not ns["_pro_dtls12"].get() or retry_fails:
                raise ns["SnapshotDtlsDecodeRejected"]("decode alert")
            return {"snapshot": "verified"}

        async def delay(seconds):
            assert seconds == 1

        ns = {"run": run, "asyncio": SimpleNamespace(sleep=delay), "_pro_dtls12": ContextVar("test", default=False)}
        names = {"run_c31_snapshot", "C31ConnectionUnavailable", "SnapshotDtlsDecodeRejected"}
        nodes = [node for node in TREE.body if getattr(node, "name", None) in names]
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(PATH), "exec"), ns)
        if retry_fails:
            with pytest.raises(ns["SnapshotDtlsDecodeRejected"]):
                await ns["run_c31_snapshot"]({"cameraModel": "T8173"}, "scall")
        else:
            assert await ns["run_c31_snapshot"]({"cameraModel": "T8173"}, "scall") == {"snapshot": "verified"}
        assert calls == ([("scall", False, False), ("call", True, False), ("call", True, True)]
                         if use_tcp_first else [("scall", False, False), ("scall", False, True)])
        assert not ns["_pro_dtls12"].get()
    asyncio.run(exercise())


def test_pro_call_info_accepts_full_and_compact_envelopes():
    info = namespace()["pro_call_info"]
    assert info({"sdp": FULL}) == (FULL, None)
    assert info({"format": "SDP", "value": {"ice": {}}}) == ({"ice": {}}, None)
    assert info({"format": "CANDIDATE", "value": "candidate:one"}) == (None, "candidate:one")
    assert info({"candidate": "candidate:two"}) == (None, "candidate:two")
    assert info({"sdp": FULL, "candidate": "a=candidate:three"}) == (FULL, "a=candidate:three")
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
        names = {"run_c31_snapshot", "C31ConnectionUnavailable", "SnapshotDtlsDecodeRejected"}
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
        assert collector.done.is_set()
        collector.start_sent = True
        done.set()
        await ns["wait_for_c31_connection"](collector, lambda: has_offer, lambda: True)
    asyncio.run(exercise())


def test_saved_dtls_diagnostics_preserve_first_fatal_alert_and_direction():
    flags = SimpleNamespace(SSL_CB_ALERT=0x4000, SSL_CB_READ=4)
    callback = next(node for node in TREE.body if isinstance(node, ast.FunctionDef)
                    and node.name == "_record_dtls_alert")
    ns = {"SSL": flags}
    exec(compile(ast.Module(body=[callback], type_ignores=[]), str(PATH), "exec"), ns)
    connection = SimpleNamespace()
    observe = ns["_record_dtls_alert"]
    observe(connection, 0, 0x250)
    observe(connection, 0x4004, (1 << 8) | 90)
    assert vars(connection) == {}
    observe(connection, 0x4004, (2 << 8) | 40)
    observe(connection, 0x4004, (2 << 8) | 80)
    observe(connection, 0x4000, (2 << 8) | 47)
    peer = SimpleNamespace(sctp=SimpleNamespace(
        state="new", transport=SimpleNamespace(state="failed", _role="client", _ssl=connection)
    ))
    counts = namespace()["recording_transport_counts"](peer)
    assert counts["dtls_fatal_alert_read"] == 40
    assert counts["dtls_fatal_alert_write"] == 47
    assert counts["dtls_role_client"] == 1
    assert counts["dtls_role_server"] == 0


@pytest.mark.parametrize(
    ("sctp", "expected"),
    [
        (None, (0, 0, 0, 0)),
        (SimpleNamespace(state="connecting", transport=SimpleNamespace(state="failed",
            pro_fingerprint_rejected=True)), (0, 1, 1, 0)),
        (SimpleNamespace(state="connected", transport=SimpleNamespace(state="connected")), (1, 0, 0, 1)),
    ],
)
def test_recording_transport_diagnostics_are_available_at_terminal_cleanup(sctp, expected):
    ns = namespace()
    transport_counts = ns["recording_transport_counts"](SimpleNamespace(sctp=sctp))
    assert tuple(transport_counts[name] for name in (
        "dtls_connected", "dtls_failed", "dtls_fingerprint_rejected", "sctp_connected",
    )) == expected


@pytest.mark.parametrize(("decoder_fails", "need_all"), [(False, False), (True, False), (False, True)])
def test_recording_validation_logs_without_a_transport_object(decoder_fails, need_all):
    collector_class = next(node for node in TREE.body if isinstance(node, ast.ClassDef)
                           and node.name == "RecordingCollector")
    validate = next(node for node in collector_class.body if isinstance(node, ast.FunctionDef)
                    and node.name == "validate")

    class DecodeError(ValueError):
        def __init__(self, code, decoded):
            super().__init__("invalid recording")
            self.code, self.decoded = code, decoded

    def decoder(*args, **kwargs):
        if decoder_fails:
            raise DecodeError(2, 3)
        return 3 if need_all else 4

    messages = []
    protocol = SimpleNamespace(validate_recording=decoder, RecordingDecodeError=DecodeError,
                               nal_counts=lambda *_: {})
    ns = {"recording_protocol": lambda: protocol, "log": messages.append, "json": json}
    exec(compile(ast.Module(body=[validate], type_ignores=[]), str(PATH), "exec"), ns)
    buffer = SimpleNamespace(packets=4, frame_timestamps=[0, 10, 20, 30], expected_frames=4,
                             expected_duration_ms=30, complete=True, first_pts=0,
                             video=b"fixture", codec="h264", packet_sizes=[1, 2, 3, 4], metadata_count_tolerance=need_all)
    collector = SimpleNamespace(buffer=buffer)
    if decoder_fails or need_all:
        with pytest.raises(DecodeError, match="invalid recording"):
            ns["validate"](collector)
    else:
        ns["validate"](collector)
        assert collector.decoded_frames == 4
    assert len(messages) == 1
    counts = json.loads(messages[0].split(": ", 1)[1])["counts"]
    expected = (3, 2) if decoder_fails else (3, 3) if need_all else (4, 0)
    assert (counts["decoded_frames"], counts["decode_error"]) == expected


def test_saved_compact_offer_retains_embedded_candidates_and_fingerprint():
    ns = namespace()
    relay = "3 1 UDP 1 192.0.2.12 48003 typ relay"
    unsafe = "a=candidate:9 1 UDP 1 192.0.2.10 48000 typ host\r\na=setup:active"
    value = {
        "ice": {"ufrag": "a", "pwd": "b", "fingerprint": "AB" * 48, "fingerprint_type": "sha-384"},
        "setup": "passive", "candidate": [relay, unsafe],
    }
    offer, full = ns["pro_offer_sdp"](value, preserve_setup=True)
    assert not full
    assert f"a=candidate:{relay}\r\n" in offer
    assert "a=fingerprint:sha-384 " in offer
    assert "48000" not in offer and "a=setup:active" not in offer
    value["ice"]["fingerprint_type"] = "sha-1"
    with pytest.raises(ValueError, match="fingerprint"):
        ns["pro_offer_sdp"](value, preserve_setup=True)


def test_saved_relay_keeps_valid_remote_candidates_from_both_sources():
    host = "a=candidate:1 1 UDP 1 192.0.2.10 48001 typ host"
    reflexive = "a=candidate:2 1 UDP 1 192.0.2.11 48002 typ srflx"
    relay = "a=candidate:3 1 UDP 1 192.0.2.12 48003 typ relay raddr 192.0.2.11 rport 48002"
    mdns = "a=candidate:4 1 UDP 1 private.local 48004 typ host"
    end = "a=end-of-candidates"
    completed = FULL + "\r\n".join([host, reflexive, relay, mdns, end, ""])
    ns = namespace()
    counts = {f"remote_{source}_{kind}": 0 for source in ("inline", "trickle")
              for kind in ("received", "rejected", "host", "srflx", "prflx", "relay")}
    assert ns["recording_relay_sdp"](completed, counts) == FULL + "\r\n".join([host, reflexive, relay, end, ""])
    for candidate in (host, reflexive, relay, mdns):
        allowed = ns["recording_relay_remote"](candidate[2:], counts, "trickle")
        assert (allowed is not None) == (candidate != mdns)
    for source in ("inline", "trickle"):
        assert [counts[f"remote_{source}_{kind}"] for kind in ("received", "rejected", "host", "srflx", "relay")] == [4, 1, 1, 1, 1]


@pytest.mark.parametrize("address", ["127.0.0.1", "224.0.0.1", "169.254.169.254", "0.0.0.0",
                                      "::1", "::ffff:127.0.0.1", "fe80::100%en0", "private.example"])
def test_saved_relay_rejects_unsafe_remote_address(address):
    ns = namespace()
    counts = {"remote_trickle_received": 0, "remote_trickle_rejected": 0, "remote_trickle_host": 0}
    assert ns["recording_relay_remote"](f"candidate:1 1 UDP 1 {address} 48001 typ host",
                                       counts, "trickle") is None
    assert list(counts.values()) == [1, 1, 0]


def test_saved_relay_policy_is_set_before_the_control_peer_gathers():
    ns = namespace()
    ns["TransportPolicy"] = SimpleNamespace(RELAY="relay")

    class Dtls:
        def __init__(self):
            connection = SimpleNamespace(_transport_policy="all")
            self.transport = SimpleNamespace(iceGatherer=SimpleNamespace(state="new", _connection=connection))

    transport = Dtls()
    peer = SimpleNamespace(getTransceivers=lambda: [], sctp=SimpleNamespace(transport=transport))
    ns["require_local_relay"](peer)
    assert transport.transport.iceGatherer._connection._transport_policy == "relay"
    transport.transport.iceGatherer.state = "gathering"
    with pytest.raises(RuntimeError, match="relay-only"):
        ns["require_local_relay"](peer)


def test_saved_local_answer_is_sent_without_waiting_for_candidate_gathering():
    async def exercise():
        answer_sent = asyncio.Event()
        stages = []

        class Peer:
            async def setLocalDescription(self, answer):
                stages.append("start")
                await answer_sent.wait()
                stages.append("gathered")

        async def send_answer(sdp):
            assert sdp == "generated offer answer"
            assert stages == ["start"]
            stages.append("sent")
            answer_sent.set()

        node = next(n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef)
                    and n.name == "send_answer_while_gathering")
        ns = {"asyncio": asyncio}
        exec(compile(ast.Module(body=[node], type_ignores=[]), str(PATH), "exec"), ns)
        await asyncio.wait_for(ns[node.name](
            Peer(), SimpleNamespace(sdp="generated offer answer"), send_answer,
        ), 2)
        assert stages == ["start", "sent", "gathered"]

    asyncio.run(exercise())


@pytest.mark.parametrize("mode", ["call", "scall"])
@pytest.mark.parametrize("offer_was_full", [False, True])
def test_t8173_uses_portal_answer_format_and_signals_end_of_candidates(mode, offer_was_full):
    async def exercise():
        events = []
        answer_sent = asyncio.Event()
        candidate = "candidate:turn 1 UDP 1 192.0.2.10 3478 typ relay"
        generated = "generated answer"
        gathered = "gathered answer"

        class Peer:
            localDescription = SimpleNamespace(sdp=gathered)

            async def setLocalDescription(self, answer):
                assert answer.sdp == generated
                events.append("gathering")
                await answer_sent.wait()
                events.append("gathered")

        class Signal:
            def account(self):
                return {}

            async def action(self, action, data):
                if "sdp" in data:
                    if mode == "call":
                        assert data["sdp"] == generated
                    else:
                        assert json.loads(data["sdp"]) == {
                            "ice": {"ufrag": "user", "pwd": "password", "fingerprint": "FINGERPRINT", "fingerprint_type": "sha-256"},
                            "setup": "active",
                        }
                    assert "gathered" not in events
                    events.append("answer")
                    answer_sent.set()
                elif "candidate" in data:
                    assert "gathered" in events
                    assert data["candidate"] in {candidate, ""}
                    events.append("candidate" if data["candidate"] else "trickle-complete")
                else:
                    pytest.fail(f"Unexpected signalling message: {action}")

        class SnapshotCollector:
            pass

        class RecordingCollector:
            pass

        ns = {
            "asyncio": asyncio, "time": SimpleNamespace(time=lambda: 0),
            "t8173_still": True, "config": {}, "signalling_mode": mode,
            "peer": Peer(), "signal": Signal(), "collector": SnapshotCollector(),
            "RecordingCollector": RecordingCollector,
            "local_ice": lambda sdp: ("user", "password", "fingerprint", [candidate] if sdp == gathered else []),
            "heartbeat_loop": lambda: asyncio.sleep(0),
            "compact_answer_setup": lambda sdp: "active", "json": json,
        }
        collect = next(node for node in TREE.body if getattr(node, "name", None) ==
                       "send_answer_while_gathering")
        complete = next(node for node in ast.walk(TREE) if getattr(node, "name", None) == "complete_answer")
        scope = ast.parse(
            "async def exercise_answer(answer):\n"
            " answer_sent = answer_full_sdp = local_trickle_complete = False\n heartbeat = None\n local_candidates = local_relay_candidates = 0\n"
        ).body[0]
        scope.body.extend([complete, *ast.parse(
            f"await complete_answer(answer, {offer_was_full!r})\nawait heartbeat\n"
            "return answer_sent, answer_full_sdp, local_trickle_complete, local_candidates, local_relay_candidates"
        ).body])
        ast.fix_missing_locations(scope)
        exec(compile(ast.Module(body=[collect, scope], type_ignores=[]), str(PATH), "exec"), ns)
        counts = await asyncio.wait_for(ns["exercise_answer"](SimpleNamespace(sdp=generated)), 2)
        assert counts == (True, mode == "call", True, 1, 1)
        assert events == ["gathering", "answer", "gathered", "candidate", "trickle-complete"]

    asyncio.run(exercise())


@pytest.mark.parametrize("mode, model, existing_recovery, uses_recovery", [
    ("snapshot", "T8173", False, True),
    ("snapshot", "T8417", False, False),
    ("snapshot", "T817L", True, True),
    ("live", "T8173", False, True),
])
def test_t8173_enables_existing_pre_dispatch_recovery_only_for_stills(
    mode, model, existing_recovery, uses_recovery,
):
    async def exercise():
        calls = []

        async def direct(config):
            calls.append(("direct", config))
            return {}

        async def recover(config, signalling_mode):
            assert signalling_mode == "scall"
            calls.append(("recover", config))
            return {}

        ds = {
            "Any": object, "os": SimpleNamespace(environ={}),
            "run": direct, "run_c31_snapshot": recover,
        }
        entry = next(node for node in TREE.body if getattr(node, "name", "") == "run_with_native")
        exec(compile(ast.Module(body=[entry], type_ignores=[]), str(PATH), "exec"), ds)
        config = {"mode": mode, "cameraModel": model, "c31OfferRecovery": existing_recovery}
        await ds["run_with_native"](config)
        assert len(calls) == 1
        route, actual = calls[0]
        assert route == ("recover" if uses_recovery else "direct")
        assert actual["c31OfferRecovery"] == (existing_recovery or mode == "snapshot" and model == "T8173")
        assert config["c31OfferRecovery"] is existing_recovery

    asyncio.run(exercise())


def test_late_channel_open_cannot_dispatch_after_still_recovery_deadline():
    class Still:
        def __init__(self):
            self.done = asyncio.Event()
            self.starts = 0

        def send_initial(self):
            self.starts += 1

    run = next(node for node in TREE.body if getattr(node, "name", "") == "run")
    callback = next(node for node in run.body if getattr(node, "name", "") == "maybe_start")
    wrapper = ast.parse("""
def make_callback(collector, t8173_still=False):
    started = False
    capture_keepalive = None
    connected = command_open = True
    return maybe_start
""")
    wrapper.body[0].body.insert(-1, callback)
    def discard_keepalive(coro):
        coro.close()

    ns = {"SnapshotCollector": Still, "RecordingCollector": type("Recording", (), {}),
          "asyncio": SimpleNamespace(create_task=discard_keepalive),
          "ICE_CANDIDATE_TYPE": {"relay": 4}, "peer": object(),
          "selected_datachannel_pair": lambda _: (1, 1)}
    exec(compile(wrapper, str(PATH), "exec"), ns)
    expired = Still()
    expired.done.set()
    ns["make_callback"](expired)()
    assert expired.starts == 0

    active = Still()
    on_open = ns["make_callback"](active)
    on_open()
    on_open()
    assert active.starts == 1

    rejected = Still()
    ns["make_callback"](rejected, t8173_still=True)()
    assert rejected.starts == 0 and rejected.done.is_set()
    assert isinstance(rejected.error, RuntimeError)

    ns["selected_datachannel_pair"] = lambda _: (4, 1)
    relayed = Still()
    ns["make_callback"](relayed, t8173_still=True)()
    assert relayed.starts == 1


def stall_namespace():
    ns = {"asyncio": asyncio, "ICE_CANDIDATE_TYPE": {"host": 1, "srflx": 2, "prflx": 3, "relay": 4}}
    names = {"SnapshotDtlsDecodeRejected", "SnapshotDtlsStalled", "C31ConnectionUnavailable",
             "snapshot_dtls_stalled", "wait_for_c31_connection"}
    nodes = [node for node in TREE.body if getattr(node, "name", None) in names]
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(PATH), "exec"), ns)
    return ns


STALL = {"dtls_connecting": 1, "dtls_fingerprint_rejected": 0, "dtls_fatal_alert_read": 0, "dtls_fatal_alert_write": 0}


@pytest.mark.parametrize("start_sent, ice, local_type, changed, expected", [
    (False, True, 4, {}, True),
    (True, True, 4, {}, False),
    (False, False, 4, {}, False),
    (False, True, 1, {}, False),
    (False, True, 4, {"dtls_connecting": 0}, False),
    (False, True, 4, {"dtls_fatal_alert_read": 50}, False),
    (False, True, 4, {"dtls_fatal_alert_write": 40}, False),
    (False, True, 4, {"dtls_fingerprint_rejected": 1}, False),
])
def test_still_dtls_stall_is_a_silent_pre_dispatch_relay_handshake(start_sent, ice, local_type, changed, expected):
    stalled = stall_namespace()["snapshot_dtls_stalled"]
    assert stalled(start_sent, ice, local_type, {**STALL, **changed}) is expected


@pytest.mark.parametrize("stalled", [False, True])
def test_still_dtls_stall_requests_the_dtls12_retry_instead_of_tcp(stalled):
    async def exercise():
        ns = stall_namespace()
        real_wait_for = asyncio.wait_for
        async def short_wait(awaitable, timeout):
            return await real_wait_for(awaitable, 0.01)
        ns["asyncio"] = SimpleNamespace(wait_for=short_wait, TimeoutError=asyncio.TimeoutError)
        collector = SimpleNamespace(done=asyncio.Event(), start_sent=False)
        expected = ns["SnapshotDtlsStalled"] if stalled else ns["C31ConnectionUnavailable"]
        with pytest.raises(expected):
            await ns["wait_for_c31_connection"](collector, lambda: True, lambda: True, lambda: stalled)
        assert collector.done.is_set()
        assert issubclass(ns["SnapshotDtlsStalled"], ns["SnapshotDtlsDecodeRejected"])
    asyncio.run(exercise())


def test_tcp_retry_prefers_the_granted_relay_that_accepts_tcp():
    async def exercise():
        server = await asyncio.start_server(lambda reader, writer: writer.close(), "127.0.0.1", 0)
        open_port = server.sockets[0].getsockname()[1]
        closed = await asyncio.start_server(lambda reader, writer: writer.close(), "127.0.0.1", 0)
        closed_port = closed.sockets[0].getsockname()[1]
        closed.close(); await closed.wait_closed()
        ns = namespace()
        ns.update(asyncio=asyncio, contextlib=__import__("contextlib"))
        node = next(n for n in TREE.body if getattr(n, "name", None) == "order_tcp_turn_servers")
        exec(compile(ast.Module(body=[node], type_ignores=[]), str(PATH), "exec"), ns)
        primary = SimpleNamespace(urls=[f"turn:localhost:{closed_port}?transport=tcp"])
        alt = SimpleNamespace(urls=[f"turn:localhost:{open_port}?transport=tcp"])
        counts = {}
        ordered = await ns["order_tcp_turn_servers"]([primary, alt], counts)
        assert ordered == [alt, primary]
        assert counts == {"turn_alt_offered": 1, "turn_tcp_primary_reachable": 0,
                          "turn_tcp_alt_reachable": 1, "turn_tcp_alt_selected": 1}
        counts = {}
        assert await ns["order_tcp_turn_servers"]([alt, primary], counts) == [alt, primary]
        assert counts["turn_tcp_alt_selected"] == 0
        server.close(); await server.wait_closed()
    asyncio.run(exercise())


def test_transport_counts_report_dtls_datagrams_without_payloads():
    counts = namespace()["recording_transport_counts"]
    dtls = SimpleNamespace(_role="client", _ssl=None, state="connecting",
                           _RTCDtlsTransport__tx_packets=6, _RTCDtlsTransport__rx_packets=0)
    result = counts(SimpleNamespace(sctp=SimpleNamespace(transport=dtls, state="connecting")))
    assert result["dtls_tx_packets"] == 6 and result["dtls_rx_packets"] == 0 and result["dtls_connecting"] == 1


@pytest.mark.parametrize("error, outcome, code", [
    (None, 1, 0), (ConnectionRefusedError(), 2, 0), (asyncio.CancelledError(), 3, 0), (OSError(), 5, 0), ("turn", 4, 441),
])
def test_relay_gathering_reports_a_fixed_outcome(error, outcome, code):
    class TransactionFailed(Exception):
        def __init__(self, response):
            self.response = response
    async def original(**kwargs):
        if error == "turn":
            raise TransactionFailed(SimpleNamespace(attributes={"ERROR-CODE": (441, "Wrong Credentials")}))
        if error is not None:
            raise error
        return "candidate", "protocol"
    ns = {"asyncio": asyncio, "TransactionFailed": TransactionFailed, "_original_relayed_candidate": original}
    names = {"RELAY_GATHER_OUTCOME", "_relay_gather", "reset_relay_gather", "_observed_relayed_candidate"}
    nodes = [n for n in TREE.body if getattr(n, "name", None) in names
             or (isinstance(n, (ast.Assign, ast.AnnAssign)) and any(
                 getattr(t, "id", None) in names for t in (n.targets if isinstance(n, ast.Assign) else [n.target])))]
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(PATH), "exec"), ns)
    ns["reset_relay_gather"]()
    async def exercise():
        if error is None:
            assert await ns["_observed_relayed_candidate"](turn_transport="tcp") == ("candidate", "protocol")
        else:
            with pytest.raises(BaseException):
                await ns["_observed_relayed_candidate"](turn_transport="tcp")
    asyncio.run(exercise())
    assert ns["_relay_gather"] == {"relay_gather_attempts": 1, "relay_gather_outcome": outcome,
                                   "relay_gather_turn_error": code, "relay_gather_tcp": 1}
