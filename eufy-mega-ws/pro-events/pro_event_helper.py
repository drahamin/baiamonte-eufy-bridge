#!/usr/bin/env python3
"""Read Pro evidence, or take one explicitly requested bounded RTC live still."""

# RTC still framing adapted from mega-yfue/eufy-sdk PR #345 (Apache-2.0).
# Modified for Baiamonte's Python one-frame worker; see NOTICE and LICENSE-eufy-sdk.

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import signal
import struct
import sys
import time
import uuid
from fractions import Fraction
from datetime import datetime, timedelta, timezone
from collections.abc import Callable
from contextvars import ContextVar
import truststore
truststore.inject_into_ssl()

from typing import Any

import aiohttp
import websockets
import aiortc.rtcdtlstransport as aiortc_dtls
from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCSessionDescription
from aiortc.sdp import candidate_from_sdp
from aioice import TransportPolicy
from aiortc.rtcdtlstransport import RTCCertificate
from OpenSSL import SSL, crypto

# HomeBase Pro presents an RSA certificate. aiortc defaults to ECDSA-only
# suites, so add the current browser-compatible RSA suites as well.
_original_ssl_context = RTCCertificate._create_ssl_context
_pro_dtls12 = ContextVar("pro_dtls12", default=False)
_web_recording_deadline: ContextVar[asyncio.Timeout | None] = ContextVar("web_recording_deadline", default=None)
WEB_RECORDING_TRANSPORT_SECONDS = 150
WEB_RECORDING_VALIDATION_SECONDS = 62
DTLS_1_2 = 0xFEFD  # RFC 6347 protocol version


def _record_dtls_alert(connection, where: int, result: int) -> None:
    if where & SSL.SSL_CB_ALERT:
        direction = "read" if where & SSL.SSL_CB_READ else "write"
        # The OpenSSL callback packs TLS alert level and a protocol enum into
        # two bytes. Keep only the first fatal alert in each direction.
        if (result >> 8) == 2:
            name = f"pro_dtls_fatal_alert_{direction}"
            if not hasattr(connection, name):
                setattr(connection, name, result & 0xFF)


def _compatible_ssl_context(self, srtp_profiles):
    context = _original_ssl_context(self, srtp_profiles)
    context.set_cipher_list(
        b"ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:"
        b"ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:"
        b"ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:"
        b"ECDHE-ECDSA-AES128-SHA:ECDHE-RSA-AES128-SHA:"
        b"ECDHE-ECDSA-AES256-SHA:ECDHE-RSA-AES256-SHA"
    )
    if _pro_dtls12.get():
        context.set_min_proto_version(DTLS_1_2)
        context.set_max_proto_version(DTLS_1_2)
    context.set_info_callback(_record_dtls_alert)
    return context


RTCCertificate._create_ssl_context = _compatible_ssl_context


def _validate_raw_peer_identity(self, remote_parameters) -> None:
    """Validate the Pro certificate fingerprint without strict ASN.1 re-parsing.

    Current HomeBase Pro firmware appends bytes to its otherwise valid DER
    certificate. OpenSSL completes DTLS and browsers validate the advertised
    fingerprint, but cryptography's strict X.509 converter rejects the trailing
    data. Hashing the exact peer DER preserves WebRTC fingerprint validation.
    """
    certificate = self._ssl.get_peer_certificate()
    der = crypto.dump_certificate(crypto.FILETYPE_ASN1, certificate)
    supported = 0
    valid = 0
    for fingerprint in remote_parameters.fingerprints:
        algorithm = fingerprint.algorithm.lower()
        digest_name = algorithm.replace("-", "")
        if digest_name not in {"sha256", "sha384", "sha512"}:
            continue
        supported += 1
        digest = hashlib.new(digest_name, der).hexdigest().upper()
        value = ":".join(digest[index : index + 2] for index in range(0, len(digest), 2))
        if fingerprint.value.upper() == value:
            valid += 1
    self.pro_fingerprint_rejected = not supported or valid != supported
    if self.pro_fingerprint_rejected:
        self._set_state(aiortc_dtls.State.FAILED)


aiortc_dtls.RTCDtlsTransport._validate_peer_identity = _validate_raw_peer_identity

ROOT = os.path.dirname(os.path.abspath(__file__))
ORACLE = os.environ.get("BAIAMONTE_SCTP_ORACLE", os.path.join(ROOT, "sctp_oracle.cjs"))
NODE = os.environ.get("NODE", "node")
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36"
)
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_RESULT_RECORDS = 300
MAX_PERSON_RECORDS = 500
ROSTER_RESPONSE_SECONDS = 3
MAX_THUMBNAIL_IN_FLIGHT = 4
THUMBNAIL_RESPONSE_SECONDS = 3
# Some HomeBase Pro firmware silently drops per-device fifteen-year archive
# queries. Current evidence must never wait on that optional compatibility path.
LIVE_QUERY_BACKFILL_SERIALS = 0


def bounded_backfill_serials(
    expected: set[str],
    current: set[str],
    at_seconds: int,
    limit: int = 2,
) -> list[str]:
    """Rotate a bounded missing-camera history slice from day to day."""
    missing = sorted(expected - current)
    safe_limit = max(0, min(int(limit), len(missing)))
    if not safe_limit:
        return []
    offset = (max(0, int(at_seconds)) // 86_400) % len(missing)
    rotated = missing[offset:] + missing[:offset]
    return rotated[:safe_limit]


def log(message: str) -> None:
    print(f"[pro-events] {message}", file=sys.stderr, flush=True)


def smart_urls(station_serial: str, region: str) -> tuple[str, str]:
    normalized = region.strip().lower()
    if normalized not in {"us", "eu", "ie"}:
        raise ValueError("Unsupported HomeBase Pro service region")
    suffix = "" if normalized == "us" else f"-{normalized}"
    base = f"https://security-smart{suffix}.eufylife.com"
    return (
        f"{base.replace('https://', 'wss://', 1)}/v1/rtc/ws/join?reqtype=nvr",
        f"{base}/v1/smart/nvr/ws/sign?station_sn={station_serial}",
    )


def portal_region(envelope: Any) -> str:
    """Trust only the portal's known service domains, never a token destination from arbitrary JSON."""
    domains = {f"mega-{region}-pr.eufy.com": region for region in ("us", "eu", "ie")}
    if not isinstance(envelope, dict) or envelope.get("code") != 0:
        raise RuntimeError("HomeBase Pro service region discovery failed")
    data = envelope.get("data")
    domain = data.get("domain") if isinstance(data, dict) else None
    if not isinstance(domain, str) or domain not in domains:
        raise RuntimeError("HomeBase Pro service region discovery failed")
    return domains[domain]


async def discover_portal_region(country: str) -> str:
    """Ask as WEB without credentials; PHONE country and RTC cluster are distinct."""
    bootstrap = "us" if country.lower() == "us" else "eu"
    async with aiohttp.ClientSession() as session:
        async with session.post(
            f"https://mega-{bootstrap}-pr.eufy.com/passport/estimate_domain",
            headers={"App-Name": "eufy_mega", "Model-Type": "WEB"},
            json={"ab": country.lower(), "mode": 1},
            timeout=aiohttp.ClientTimeout(total=5),
            allow_redirects=False,
        ) as response:
            if response.status != 200:
                raise RuntimeError("HomeBase Pro service region discovery failed")
            raw = bytearray()
            async for chunk in response.content.iter_chunked(8192):
                raw.extend(chunk)
                if len(raw) > 65_536:
                    raise RuntimeError("HomeBase Pro service region response exceeded limit")
            return portal_region(json.loads(raw))


def build_command(account_id: str, command: int, payload: Any, segment: int) -> bytes:
    body = json.dumps(
        {"account_id": account_id, "cmd": command, "payload": payload},
        separators=(",", ":"),
    ).encode()
    header = bytearray(16)
    header[:4] = b"XZYH"
    struct.pack_into("<H", header, 4, 1350)
    struct.pack_into("<I", header, 6, len(body))
    header[11] = segment & 0xFF
    header[12] = 255
    header[15] = 2
    return bytes(header) + body


def build_live_command(account_id: str, channel: int, segment: int, *, stop: bool = False) -> bytes:
    """SDK #345's Pro play-slot-1 request; never used by evidence maintenance."""
    if type(channel) is not int or not 0 <= channel <= 254:
        raise ValueError("Invalid Pro camera channel")
    payload = {} if stop else {
        "ClientOS": "WEB", "entrytype": 0, "camera_type": 0, "key": "",
        "msg_id": 116, "audio_chn": -1, "streamtype": 2, "stitch_mode": 1,
        "chn_list": [{"index": 0, "chn": channel, "sensor": 0, "isUps": 0, "isClicked": True}],
        "pip_cord": {"x1": 0, "y1": 0, "x2": 0, "y2": 0},
        "station_video_type": 6, "play_id": 1,
    }
    frame = bytearray(build_command(account_id, 1004 if stop else 1003, payload, segment))
    frame[14] = 1  # Portal streamId, distinct from the camera's channel.
    return bytes(frame)


def parse_live_media(frame: bytes, link: int) -> bytes | None:
    """Accept complete AVC/HEVC frames on the owned live link/play channel."""
    if link != 5 or len(frame) < 38 or frame[:4] != b"XZYH":
        return None
    if struct.unpack_from("<H", frame, 4)[0] != 1300 or frame[12] != 101:
        return None
    length = struct.unpack_from("<I", frame, 6)[0]
    if length < 22 or length > len(frame) - 16:
        return None
    body = frame[16:16 + length]
    video_length = struct.unpack_from("<I", body, 0)[0]
    width, height = struct.unpack_from("<HH", body, 10)
    if body[5] not in {0, 1} or not 0 < video_length <= 4 * 1024 * 1024 or video_length > len(body) - 22:
        return None
    if width > 4096 or height > 4096 or width * height > 4096 * 2160:
        return None
    return body[22:22 + video_length]


def encode_live_still(frame) -> bytes:
    """Encode a high-quality JPEG within the companion's existing WS size limit."""
    import av

    if not 0 < frame.width <= 4096 or not 0 < frame.height <= 4096 or frame.width * frame.height > 4096 * 2160:
        raise ValueError("Pro snapshot dimensions exceed limit")
    encoder = av.CodecContext.create("mjpeg", "w")
    encoder.width, encoder.height = frame.width, frame.height
    encoder.pix_fmt = "yuvj420p"
    encoder.time_base = Fraction(1, 1)
    encoder.flags |= av.codec.context.Flags.qscale
    encoder.global_quality = 3 * 118  # libavcodec FF_QP2LAMBDA; fixed high quality.
    rgb = frame.reformat(format="yuvj420p")
    rgb.pts, rgb.time_base = 0, Fraction(1, 1)
    encoded = b"".join(bytes(packet) for packet in [*encoder.encode(rgb), *encoder.encode(None)])
    if not encoded.startswith(b"\xff\xd8\xff") or len(encoded) > 2 * 1024 * 1024:
        raise ValueError("Pro snapshot encoding exceeded limit")
    return encoded


def build_event_query(
    account_id: str,
    start_seconds: int,
    end_seconds: int,
    segment: int,
    device_serial: str | None = None,
    transaction: str | None = None,
) -> bytes:
    where: list[dict[str, Any]] = []
    if device_serial:
        where.append({"fields": "device_sn", "operate": "=", "val": device_serial})
    where.append({"fields": "storage_type", "operate": "<=", "val": 3})
    query = {
        "start_date": str(end_seconds),
        "end_date": str(start_seconds),
        "start_id": 0,
        "end_id": 0,
        "query": [],
        "flag": 0,
        "res_unzip": 1,
        "count": 100,
        "where": where,
        "or": [],
        "or_and": [],
        "in_or": {},
        "need_ai": 1,
        "delete_face_flag": 1,
    }
    return build_command(
        account_id,
        1306,
        {
            "cmd": 10066,
            "table": "history_record_info",
            "transaction": transaction or str(time.time_ns() // 1_000_000),
            "payload": query,
        },
        segment,
    )


def build_combined_ai_query(account_id: str, start_seconds: int, end_seconds: int,
                            segment: int, transaction: str) -> bytes:
    """One bounded read-only 10011 history/AI page; no face-library reads."""
    return build_command(account_id, 1306, {
        "cmd": 10011, "table": "history_record_info", "transaction": transaction,
        "payload": {
            "count": 100,
            "start_date": datetime.fromtimestamp(start_seconds, timezone.utc).strftime("%Y%m%d"),
            "end_date": datetime.fromtimestamp(end_seconds, timezone.utc).strftime("%Y%m%d"),
            "start_id": 0, "end_id": 1, "flag": 0, "need_ai": 1,
            "res_unzip": 1, "update_time": "0", "start_time": "0", "alarm_id": "",
        },
    }, segment)


def build_table_query(account_id: str, table: str, segment: int, transaction: str | None = None) -> bytes:
    """Read one bounded HomeBase table through the Pro command channel."""
    return build_command(
        account_id,
        1306,
        {
            "cmd": 10000,
            "table": table,
            "transaction": transaction or str(time.time_ns() // 1_000_000),
            "payload": {
                "count": MAX_PERSON_RECORDS,
                "start_date": "",
                "end_date": "",
                "start_id": 0,
                "end_id": 1,
                "flag": 0,
                "need_ai": 1,
                "res_unzip": 1,
                "update_time": "0",
                "start_time": "0",
                "alarm_id": "",
            },
        },
        segment,
    )


def build_heartbeat() -> bytes:
    prefix = bytearray(20)
    prefix[1] = 9
    struct.pack_into("<H", prefix, 4, 16)
    prefix[12] = 99
    header = bytearray(16)
    header[:4] = b"XZYH"
    struct.pack_into("<H", header, 4, 1139)
    header[15] = 2
    return bytes(prefix) + bytes(header)


def parse_signal(raw: str | bytes) -> tuple[Any, Any]:
    if isinstance(raw, bytes):
        raw = raw.decode("utf8", "replace")
    outer = json.loads(raw)
    inner = outer.get("data")
    if isinstance(inner, str):
        inner = json.loads(inner)
    data = inner.get("data") if isinstance(inner, dict) else None
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except json.JSONDecodeError:
            pass
    return inner, data


def pro_call_info(data: dict[str, Any]) -> tuple[Any, Any]:
    """Normalize the two SDP and candidate envelopes accepted by the upstream RTC SDK."""
    if data.get("format") == "CANDIDATE":
        return None, data.get("value")
    candidate = data.get("candidate")
    if data.get("format") == "SDP":
        return data.get("value") or data.get("sdp"), candidate
    return data.get("sdp"), candidate


def offer_sdp(ice: dict[str, str], setup: str, fingerprint_type: str = "sha-256") -> str:
    fingerprint = ":".join(
        ice["fingerprint"][index : index + 2]
        for index in range(0, len(ice["fingerprint"]), 2)
    )
    return (
        "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
        "a=group:BUNDLE 2\r\na=msid-semantic: WMS\r\n"
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
        "c=IN IP4 127.0.0.1\r\na=mid:2\r\na=ice-options:trickle\r\n"
        f"a=ice-ufrag:{ice['ufrag']}\r\na=ice-pwd:{ice['pwd']}\r\n"
        f"a=fingerprint:{fingerprint_type} {fingerprint}\r\na=setup:{setup}\r\n"
        "a=sctp-port:5000\r\na=max-message-size:262144\r\n"
    )


def pro_offer_sdp(
    value: Any, *, preserve_setup: bool = False, portal_still: bool = False,
) -> tuple[str, bool]:
    """Accept the compact or full offer selected by the hub, preserving fingerprint checks."""
    if isinstance(value, str):
        if len(value) > 65_536:
            raise ValueError("Pro SDP offer exceeds limit")
        if value.lstrip().startswith("v=0"):
            if preserve_setup:
                return value, True
            # Match the SDK's DTLS role for the existing event and live paths.
            return re.sub(r"(?m)^a=setup:(?:actpass|active)(?=\r?$)", "a=setup:passive", value), True
        value = json.loads(value)
    if not isinstance(value, dict) or not isinstance(value.get("ice"), dict):
        raise ValueError("Invalid Pro SDP offer")
    ice = value["ice"]
    fingerprint_type = "sha-256"
    if preserve_setup or portal_still:
        fingerprint_type = str(ice.get("fingerprint_type") or "sha-256").lower()
        if fingerprint_type not in {"sha-256", "sha-384", "sha-512"}:
            raise ValueError("Unsupported HomeBase Pro offer fingerprint type")
    setup = "passive" if portal_still else value.get("setup", "actpass")
    sdp = offer_sdp(ice, setup, fingerprint_type)
    candidates = value.get("candidate")
    if (preserve_setup or portal_still) and isinstance(candidates, list):
        for candidate in candidates[:64]:
            if isinstance(candidate, str) and 0 < len(candidate) <= 512 and re.fullmatch(r"[ -~]+", candidate):
                candidate = candidate.removeprefix("a=").removeprefix("candidate:")
                if candidate:
                    sdp += f"a=candidate:{candidate}\r\n"
    return sdp, False


def pro_turn_servers(turn: Any, *, prefer_tcp: bool = False) -> list[RTCIceServer]:
    """Use only bounded relay credentials supplied by the authenticated RTC service."""
    if not isinstance(turn, dict):
        return []
    user, password = turn.get("turn_user"), turn.get("turn_password")
    if not all(isinstance(v, str) and 0 < len(v) <= 1024 for v in (user, password)):
        return []
    servers = []
    for prefix in ("", "alt_"):
        host, port = turn.get(prefix + "turn_addr"), turn.get(prefix + "turn_port")
        if not isinstance(host, str) or re.fullmatch(r"[A-Za-z0-9.-]{1,253}", host) is None:
            continue
        if type(port) is not int or not 1 <= port <= 65535:
            continue
        # aiortc uses only the first TURN URL. Reorder it explicitly when the
        # owned C31 retry needs a genuinely different relay transport.
        transports = ("tcp", "udp") if prefer_tcp else ("udp", "tcp")
        urls = [f"turn:{host}:{port}?transport={transport}" for transport in transports]
        servers.append(RTCIceServer(urls=urls, username=user, credential=password))
    return servers


def pro_application_section(sdp: str) -> tuple[str, int]:
    sections = re.split(r"(?m)^m=", sdp)[1:]
    for index, section in enumerate(sections):
        if section.startswith("application "):
            mid = re.search(r"(?m)^a=mid:([^\r\n]+)", section)
            return (mid.group(1) if mid else "2"), index
    return "2", 0


def local_ice(sdp: str) -> tuple[str, str, str, list[str]]:
    ufrag = re.search(r"a=ice-ufrag:(\S+)", sdp)
    password = re.search(r"a=ice-pwd:(\S+)", sdp)
    fingerprint = re.search(r"a=fingerprint:sha-256 (\S+)", sdp)
    if not ufrag or not password or not fingerprint:
        raise RuntimeError("WebRTC answer did not contain complete ICE credentials")
    candidates = re.findall(r"a=(candidate:\S[^\r\n]*)", sdp)
    return (
        ufrag.group(1),
        password.group(1),
        fingerprint.group(1).replace(":", ""),
        candidates,
    )


def compact_answer_setup(sdp: str) -> str:
    """Advertise the same DTLS role aiortc will use on the data channel."""
    match = re.search(r"(?m)^a=setup:(active|passive)(?=\r?$)", sdp)
    if not match:
        raise ValueError("WebRTC answer did not contain a concrete DTLS role")
    return match.group(1)


async def send_answer_while_gathering(peer, answer, send_answer) -> None:
    """Send the original SDP answer before aiortc finishes gathering local TURN candidates."""
    gather = asyncio.create_task(peer.setLocalDescription(answer))
    try:
        # Start applying the generated answer before exposing it to the peer.
        await asyncio.sleep(0)
        if gather.done():
            gather.result()
        await send_answer(answer.sdp)
        await gather
    finally:
        if not gather.done():
            gather.cancel()
        await asyncio.gather(gather, return_exceptions=True)


RECORDING_REMOTE_TYPES = ("host", "srflx", "prflx", "relay")


def recording_relay_remote(value: str, counts: dict[str, int], source: str):
    """Accept numeric candidates from the signed remote peer, not local direct routes."""
    counts[f"remote_{source}_received"] += 1
    try:
        if not value.startswith("candidate:") or len(value) > 512 or not re.fullmatch(r"[ -~]+", value):
            raise ValueError("invalid candidate framing")
        if value.split()[6:7] != ["typ"]:
            raise ValueError("invalid candidate type field")
        candidate = candidate_from_sdp(value.removeprefix("candidate:"))
        address = ipaddress.ip_address(candidate.ip)
        if (candidate.type not in RECORDING_REMOTE_TYPES or candidate.component != 1
                or candidate.protocol.lower() != "udp" or not 1 <= candidate.port <= 65535
                or "%" in candidate.ip or address.is_unspecified or address.is_loopback
                or address.is_multicast or address.is_link_local
                or getattr(address, "ipv4_mapped", None) is not None):
            raise ValueError("unsupported remote candidate")
    except (ValueError, AssertionError, IndexError):
        counts[f"remote_{source}_rejected"] += 1
        return None
    counts[f"remote_{source}_{candidate.type}"] += 1
    return candidate


def recording_relay_sdp(sdp: str, counts: dict[str, int]) -> str:
    """Filter invalid remote candidates without projecting the local TURN policy onto the hub."""
    return "".join(
        line for line in sdp.splitlines(keepends=True)
        if not line.startswith("a=candidate:")
        or recording_relay_remote(line[2:].rstrip("\r\n"), counts, "inline") is not None
    )


def require_local_relay(peer) -> None:
    """Set aioice's relay policy before the pinned aiortc release gathers candidates."""
    dtls = {transceiver.receiver.transport for transceiver in peer.getTransceivers()}
    if peer.sctp is not None:
        dtls.add(peer.sctp.transport)
    for transport in dtls:
        gatherer = transport.transport.iceGatherer
        connection = gatherer._connection
        if gatherer.state != "new" or not hasattr(connection, "_transport_policy"):
            raise RuntimeError("HomeBase Pro relay-only ICE policy unavailable")
        connection._transport_policy = TransportPolicy.RELAY


# Stable numeric categories for the redacted worker summary.
ICE_CANDIDATE_TYPE = {"host": 1, "srflx": 2, "prflx": 3, "relay": 4}


def selected_datachannel_pair(peer) -> tuple[int, int]:
    """Report type categories only from the nominated SCTP data-channel pair."""
    if peer.sctp is None:
        return 0, 0
    connection = peer.sctp.transport.transport.iceGatherer._connection
    pair = getattr(connection, "_nominated", {}).get(1)
    if pair is None:
        return 0, 0
    return (ICE_CANDIDATE_TYPE.get(pair.local_candidate.type, 0),
            ICE_CANDIDATE_TYPE.get(pair.remote_candidate.type, 0))


def recording_transport_counts(peer) -> dict[str, int]:
    sctp = peer.sctp
    dtls = sctp.transport if sctp is not None else None
    ssl = getattr(dtls, "_ssl", None)
    return {
        "dtls_role_client": int(getattr(dtls, "_role", None) == "client"),
        "dtls_role_server": int(getattr(dtls, "_role", None) == "server"),
        "dtls_fatal_alert_read": getattr(ssl, "pro_dtls_fatal_alert_read", 0),
        "dtls_fatal_alert_write": getattr(ssl, "pro_dtls_fatal_alert_write", 0),
        "dtls_connected": int(dtls is not None and dtls.state == "connected"),
        "dtls_failed": int(dtls is not None and dtls.state == "failed"),
        "dtls_connecting": int(dtls is not None and dtls.state == "connecting"),
        "dtls_fingerprint_rejected": int(getattr(dtls, "pro_fingerprint_rejected", False)),
        "sctp_connected": int(sctp is not None and sctp.state == "connected"),
    }


class Oracle:
    RECORDING_LINKS = {0, 1, 2, 3, 4, 5, 99}
    RECORDING_COMMANDS = {1300, 1301, 1302, 1303, 1304, 1306, 1350, 1700}

    def __init__(self, *, recording: bool = False) -> None:
        self.recording = recording
        self.process: asyncio.subprocess.Process | None = None
        self.ready = asyncio.Event()
        self.frames: asyncio.Queue[tuple[int, bytes]] = asyncio.Queue(maxsize=8)
        self.send_packet: Callable[[bytes], None] | None = None
        self.input_packets = 0
        self.output_frames = 0
        self.framing_errors = 0
        self.playback_frames = 0
        self.playback_frames_rejected = 0
        self.playback_commands = dict.fromkeys(("1300", "1301", "1302", "1303", "other", "invalid"), 0)
        self.non_ptcs_messages = 0
        self.receiver_packets_unsent = 0
        self.receiver_packet_bytes_unsent = 0
        self.receiver_packets_before_last_playback = 0
        self.input_bytes = 0
        self.output_bytes = 0
        self.non_ptcs_bytes = 0
        self.timer_errors = 0
        self.timer_tick_confirmed = False
        self.link_commands: dict[str, int] = {}

    async def start(self) -> None:
        self.process = await asyncio.create_subprocess_exec(
            NODE,
            ORACLE,
            *(["--recording-diagnostics"] if self.recording else []),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=32 * 1024 * 1024,
        )
        asyncio.create_task(self._read_stdout())
        asyncio.create_task(self._read_stderr())
        await asyncio.wait_for(self.ready.wait(), 15)

    async def _read_stdout(self) -> None:
        assert self.process and self.process.stdout
        async for line in self.process.stdout:
            try:
                message = json.loads(line)
                event = message.get("event")
                if event == "ready":
                    self.ready.set()
                elif event == "packet" and message.get("source") == "sender" and self.send_packet:
                    self.send_packet(base64.b64decode(message["data"]))
                elif event == "frame":
                    frame = (int(message.get("link", 0)), base64.b64decode(message["data"]))
                    self.output_frames += 1
                    self.playback_frames += int(frame[0] == 4)
                    if frame[0] == 4:
                        self.receiver_packets_before_last_playback = self.receiver_packets_unsent
                    if self.recording:
                        link, data = frame
                        self.output_bytes += len(data)
                        command = None
                        if len(data) >= 16 and data[:4] == b"XZYH":
                            command = int.from_bytes(data[4:6], "little")
                        command_key = ("invalid" if command is None else
                                       str(command) if command in self.RECORDING_COMMANDS else "other")
                        link_key = link if link in self.RECORDING_LINKS else "other"
                        counter = f"oracle_link_{link_key}_cmd_{command_key}"
                        self.link_commands[counter] = self.link_commands.get(counter, 0) + 1
                        if link == 4:
                            playback_key = command_key if command_key in self.playback_commands else "other"
                            self.playback_commands[playback_key] += 1
                    await self.frames.put(frame)
                elif event == "playback_frame_rejected":
                    self.playback_frames_rejected += 1
                elif event == "timer_tick" and self.recording:
                    self.timer_tick_confirmed = True
                elif event == "timer_error" and self.recording:
                    self.timer_errors += 1
                elif event == "receiver_packet_unsent" and self.recording:
                    size = message.get("size")
                    if type(size) is int and size >= 0:
                        self.receiver_packets_unsent += 1
                        self.receiver_packet_bytes_unsent += min(65536, size)
                elif event == "error":
                    self.framing_errors += 1
                    log("SCTP framing rejected a packet")
            except (ValueError, KeyError):
                continue

    async def _read_stderr(self) -> None:
        assert self.process and self.process.stderr
        async for line in self.process.stderr:
            value = line.decode("utf8", "replace").strip()
            if value and "SCTP Version" not in value:
                log(value[:160])

    def _write(self, message: dict[str, str]) -> None:
        if not self.process or not self.process.stdin:
            raise RuntimeError("SCTP framing helper is unavailable")
        self.process.stdin.write((json.dumps(message) + "\n").encode())

    def send(self, frame: bytes) -> None:
        self._write({"operation": "send", "data": base64.b64encode(frame).decode()})

    def receive(self, packet: bytes) -> None:
        self._write({"operation": "receive", "data": base64.b64encode(packet).decode()})
        self.input_packets += 1
        if self.recording:
            self.input_bytes += len(packet)

    async def close(self) -> None:
        if self.process and self.process.returncode is None:
            self.process.terminate()
            try:
                await asyncio.wait_for(self.process.wait(), 3)
            except asyncio.TimeoutError:
                self.process.kill()


class Signal:
    def __init__(self, websocket, station_serial: str, session_id: str, account_id: str, token: str, compatibility: bool = False) -> None:
        self.websocket = websocket
        self.station_serial = station_serial
        self.session_id = session_id
        self.account_id = account_id
        self.token = token
        self.compatibility = compatibility

    async def send(self, inner: dict[str, Any]) -> None:
        message_id = str(uuid.uuid4()) if self.compatibility else "0" if inner.get("action") == 1 else f"{self.token}_{uuid.uuid4().hex}"
        await self.websocket.send(json.dumps({"msgid": message_id, "data": json.dumps(inner)}))

    async def join(self) -> None:
        await self.send(
            {
                "code": 200,
                "action": 1,
                "data": self.session_id,
                "sn": self.station_serial,
                "source": "WEB",
                "ts": int(time.time()),
            }
        )

    async def action(self, data_type: str, data: dict[str, Any]) -> None:
        timestamp = int(time.time())
        await self.send(
            {
                "code": 200,
                "action": 3,
                "sessionId": self.session_id,
                "sn": self.station_serial,
                "subSn": "",
                "channelId": 0,
                "isResponse": 0,
                "dataType": data_type,
                "source": "WEB",
                "ts": timestamp,
                "data": json.dumps({**data, "timestamp": timestamp, "account": self.account(timestamp)}),
            }
        )

    def account(self, timestamp: int | None = None) -> str:
        if self.compatibility:
            # Older Pro firmware used this as a random session tag. The socket
            # is still authenticated with the same Mega token and RTC sign.
            return hashlib.md5(uuid.uuid4().bytes, usedforsecurity=False).hexdigest()
        ts = int(time.time()) if timestamp is None else timestamp
        return hmac.new(self.token.encode(), f"0{self.account_id}{ts}".encode(), hashlib.sha256).hexdigest()


async def release_pro_signalling(signal: Signal) -> None:
    """Release only this worker's signed RTC session before closing its socket."""
    try:
        async with asyncio.timeout(1):
            await signal.action("hangup", {})
        log("RTC owned signalling session released")
    except Exception:
        # An already-closed socket must not discard completed metadata or mask
        # the original failure; the signed session identifies only this caller.
        log("RTC owned signalling session already closed")


class EventCollector:
    def __init__(self, config: dict[str, Any], oracle: Oracle) -> None:
        self.config = config
        self.oracle = oracle
        self.account_id = config["accountId"]
        self.expected = {item for item in config.get("expectedDeviceSerials", []) if isinstance(item, str) and item}
        self.pending_filters: list[str] = []
        self.queried_filters: set[str] = set()
        self.latest: dict[str, dict[str, Any]] = {}
        self.records: list[dict[str, Any]] = []
        self.pictures: list[dict[str, Any]] = []
        self.evidence: list[dict[str, Any]] = []
        self.events: list[dict[str, Any]] = []
        self.combined_ai_dates: list[int] = []
        self.combined_ai_attempted = False
        self.combined_ai_status = "not_queried"
        self.ai_table_attempted = False
        self.ai_table_status = "not_queried"
        self.ai_table_rows = 0
        self.ai_table_transaction: str | None = None
        self.ai_table_timer: asyncio.TimerHandle | None = None
        self.people: list[dict[str, Any]] = []
        self.thumbnail_budget_timer: asyncio.TimerHandle | None = None
        self.thumbnail_queue: list[tuple[str, str]] = []
        self.thumbnail_by_path: dict[str, str] = {}
        self.thumbnail_timeouts: dict[str, asyncio.TimerHandle] = {}
        self.thumbnail_responses = 0
        self.thumbnail_images = 0
        self.thumbnail_matches = 0
        self.thumbnail_decoded = 0
        self.done = asyncio.Event()
        self.error: Exception | None = None
        self.segment = 0
        self.phase = "roster"
        self.transaction_clock = 0
        self.pending_transaction: str | None = None
        self.roster_transaction: str | None = None
        self.roster_received = False
        self.event_reply_timer: asyncio.TimerHandle | None = None
        self.event_read_mode = "aic"
        self.start_seconds = int(config["startSeconds"])
        self.end_seconds = int(config["endSeconds"])
        self.archive_start = self.end_seconds - 15 * 365 * 24 * 60 * 60

    def next_segment(self) -> int:
        self.segment = (self.segment % 250) + 1
        return self.segment

    def next_transaction(self) -> str:
        self.transaction_clock = max(self.transaction_clock + 1, time.time_ns() // 1_000_000)
        self.pending_transaction = str(self.transaction_clock)
        return self.pending_transaction

    def send_initial(self) -> None:
        self.roster_transaction = self.next_transaction()
        self.oracle.send(build_table_query(self.account_id, "person_basic_info", self.next_segment(), self.roster_transaction))

    def send_event_initial(self) -> None:
        # Native app/SDK recording reads use calendar-day COMBINATION_WITH_AI.
        # A successful whole-table read may be empty on otherwise active Pros.
        if self.config.get("_nativeCombinedFirst") is True:
            self.send_combined_ai()
            return
        self.oracle.send(
            build_event_query(
                self.account_id,
                self.start_seconds,
                self.end_seconds,
                self.next_segment(),
                transaction=self.next_transaction(),
            )
        )
        try:
            self.event_reply_timer = asyncio.get_running_loop().call_later(8, self.send_event_fallback)
        except RuntimeError:
            # Packet-builder regression tests run without a live event loop.
            pass

    def send_event_fallback(self) -> None:
        """A firmware that ignores the AIC query may still expose its stored event covers."""
        if self.done.is_set() or self.phase != "initial":
            return
        if self.event_reply_timer is not None:
            self.event_reply_timer.cancel()
            self.event_reply_timer = None
        self.event_read_mode = "history_table"
        self.oracle.send(build_table_query(self.account_id, "history_record_info", self.next_segment(), self.next_transaction()))

    @staticmethod
    def parse_tables(value: Any) -> list[dict[str, Any]]:
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except json.JSONDecodeError:
                return []
        return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []

    @staticmethod
    def rows(tables: list[dict[str, Any]], name: str) -> list[dict[str, Any]]:
        table = next((item for item in tables if item.get("table_name") == name), None)
        payload = table.get("payload") if isinstance(table, dict) else []
        if isinstance(payload, str):
            try:
                payload = json.loads(payload)
            except json.JSONDecodeError:
                payload = []
        return [item for item in payload if isinstance(item, dict)] if isinstance(payload, list) else []

    @staticmethod
    def record_time(record: dict[str, Any]) -> int:
        value = record.get("start_utc") or record.get("start_time") or record.get("update_time") or 0
        try:
            return int(value)
        except (TypeError, ValueError):
            return 0

    def add_person_associations(self, rows: list[dict[str, Any]]) -> None:
        selected_ids = {str(item["record_id"]): item["record_id"]
                        for item in [*self.records, *self.latest.values()] if item.get("record_id") is not None}
        seen = {(str(item.get("record_id")), item.get("person_id")) for item in self.events}
        for item in rows[:MAX_PERSON_RECORDS]:
            record_id = selected_ids.get(str(item.get("record_id")))
            person_id = item.get("person_id", item.get("personId", item.get("personID")))
            if type(person_id) is int:
                pass
            elif isinstance(person_id, str) and person_id.isascii() and person_id.isdecimal():
                person_id = int(person_id)
            else:
                continue
            key = (str(record_id), person_id)
            if record_id is not None and 0 < person_id < 2 ** 53 and key not in seen:
                self.events.append({"record_id": record_id, "person_id": person_id})
                seen.add(key)

    def send_combined_ai(self) -> None:
        if not self.combined_ai_attempted:
            self.combined_ai_attempted = True
            self.combined_ai_status = "pending"
            # 10011 is a calendar-day query, not a multi-day range. Read newest
            # first, with one shared deadline and at most eight daily pages.
            last_day = datetime.fromtimestamp(self.end_seconds, timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
            first_day = datetime.fromtimestamp(self.start_seconds, timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
            count = min(8, max(1, (last_day - first_day).days + 1))
            self.combined_ai_dates = [int((last_day - timedelta(days=offset)).timestamp()) for offset in range(count)]
            self.ai_table_timer = asyncio.get_running_loop().call_later(12, self.skip_combined_ai)
        self.phase = "combined_ai"
        day_seconds = self.combined_ai_dates.pop(0)
        transaction = self.next_transaction()
        self.oracle.send(build_combined_ai_query(self.account_id, day_seconds,
                         day_seconds, self.next_segment(), transaction))

    def skip_combined_ai(self) -> None:
        if self.phase != "combined_ai":
            return
        self.combined_ai_status = "timed_out"
        if self.ai_table_timer is not None:
            self.ai_table_timer.cancel()
            self.ai_table_timer = None
        self.pending_transaction = None
        if not self.records and self.config.get("_nativeCombinedFirst") is True and self.event_read_mode == "aic":
            self.phase = "initial"
            self.send_event_fallback()
            return
        self.phase = "filters"
        self.send_next_filter_or_thumbnails()

    def add_response(self, response: dict[str, Any]) -> None:
        transaction = str(response.get("transaction", ""))
        is_roster = transaction == self.roster_transaction and not self.roster_received
        if not transaction or (transaction != self.pending_transaction and not is_roster):
            return
        if self.done.is_set():
            return
        if self.phase == "combined_ai" and transaction == self.pending_transaction:
            self.pending_transaction = None
            successful = response.get("mIntRet", 0) == 0
            if successful:
                tables = self.parse_tables(response.get("data"))
                # Only named, documented metadata tables are accepted. In particular,
                # face/embedding libraries returned beside history are never forwarded.
                history = self.rows(tables, "history_record_info")[:100]
                for record in history:
                    serial = record.get("device_sn")
                    if not isinstance(serial, str) or not serial or serial == self.config.get("stationSn"):
                        continue
                    if len(self.records) < MAX_RESULT_RECORDS:
                        self.records.append(record)
                    current = self.latest.get(serial)
                    if current is None or self.record_time(record) > self.record_time(current):
                        self.latest[serial] = record
                self.pictures.extend(self.rows(tables, "record_crop_picture_info")[:MAX_RESULT_RECORDS])
                self.evidence.extend(self.rows(tables, "smart_search_info")[:MAX_RESULT_RECORDS])
                self.add_person_associations(history)
                self.add_person_associations(self.rows(tables, "event_record_info"))
                self.add_person_associations(self.rows(tables, "event_person_list"))
                known_people = {str(item.get("person_id")) for item in self.people}
                for person in self.rows(tables, "person_basic_info")[:MAX_PERSON_RECORDS]:
                    if str(person.get("person_id")) not in known_people:
                        self.people.append(person)
                        known_people.add(str(person.get("person_id")))
            if successful and self.combined_ai_dates and len(self.records) < MAX_RESULT_RECORDS:
                self.send_combined_ai()
                return
            self.combined_ai_status = "success" if successful else "rejected"
            if self.ai_table_timer is not None:
                self.ai_table_timer.cancel()
                self.ai_table_timer = None
            if not self.records and self.config.get("_nativeCombinedFirst") is True and self.event_read_mode == "aic":
                self.phase = "initial"
                self.send_event_fallback()
                return
            self.phase = "filters"
            self.send_next_filter_or_thumbnails()
            return
        if self.phase == "event_people" and transaction == self.ai_table_transaction:
            if self.ai_table_timer is not None:
                self.ai_table_timer.cancel()
                self.ai_table_timer = None
            self.pending_transaction = None
            self.ai_table_status = "success" if response.get("mIntRet", 0) == 0 else "rejected"
            if response.get("mIntRet", 0) == 0:
                tables = self.parse_tables(response.get("data"))
                rows = (self.rows(tables, "event_person_list")
                        if any("table_name" in item for item in tables) else tables)
                self.ai_table_rows = min(len(rows), MAX_PERSON_RECORDS)
                self.add_person_associations(rows)
            self.phase = "filters"
            self.send_next_filter_or_thumbnails()
            return
        if response.get("mIntRet", 0) != 0:
            if is_roster:
                self.skip_optional_roster()
            elif self.phase == "initial" and self.event_read_mode == "aic":
                self.send_event_fallback()
            else:
                self.error = RuntimeError("HomeBase Pro event query failed")
                self.done.set()
            return
        tables = self.parse_tables(response.get("data"))
        # Whole-table reads return raw rows, while AIC reads return named table wrappers.
        # The echoed transaction determines which requested table owns these rows.
        if response.get("cmd") in {10000, 10066} and not any("table_name" in item for item in tables):
            tables = [{"table_name": "person_basic_info" if is_roster else "history_record_info", "payload": tables}]
        table_names = {
            item.get("table_name")
            for item in tables
            if isinstance(item.get("table_name"), str)
        }
        is_roster_response = "person_basic_info" in table_names
        is_event_response = bool(
            {"history_record_info", "record_crop_picture_info", "smart_search_info"}
            & table_names
        )
        if is_roster_response:
            if not is_roster:
                return
            self.roster_received = True
            self.people.extend(self.rows(tables, "person_basic_info")[:MAX_PERSON_RECORDS])
            if self.phase == "roster":
                self.phase = "initial"
                self.send_event_initial()
            # A roster reply may arrive after the bounded fallback has already
            # started the event query. Do not mistake that late reply for an
            # empty event result and advance the event-query state machine.
            if not is_event_response:
                return
        elif self.phase == "roster":
            # Some firmware returns a successful but table-less response.
            self.skip_optional_roster()
            if not is_event_response:
                return
        elif transaction == self.roster_transaction:
            return
        if self.phase not in {"initial", "filters"} or not is_event_response:
            return
        self.pending_transaction = None
        if self.event_reply_timer is not None:
            self.event_reply_timer.cancel()
            self.event_reply_timer = None
        history = self.rows(tables, "history_record_info")
        pictures = self.rows(tables, "record_crop_picture_info")
        smart = self.rows(tables, "smart_search_info")
        if self.phase == "initial" and self.event_read_mode == "aic" and not history:
            # Some firmware acknowledges AIC with an empty success while the
            # supported whole history table still has the recording covers.
            self.send_event_fallback()
            return
        for record in history:
            serial = record.get("device_sn")
            if not isinstance(serial, str) or not serial:
                continue
            current = self.latest.get(serial)
            if current is None or self.record_time(record) > self.record_time(current):
                self.latest[serial] = record
        if self.phase == "initial":
            self.records.extend(history[:MAX_RESULT_RECORDS])
            self.pictures.extend(pictures[:MAX_RESULT_RECORDS])
            self.evidence.extend(smart[:MAX_RESULT_RECORDS])
            # Keep the current-window query responsive. Quiet cameras are
            # backfilled two at a time on a daily rotation instead of issuing
            # an unbounded sequence of fifteen-year searches in one session.
            self.pending_filters = bounded_backfill_serials(
                self.expected,
                set(self.latest),
                self.end_seconds,
                LIVE_QUERY_BACKFILL_SERIALS,
            )
            self.phase = "filters"
        elif self.phase == "filters":
            self.records.extend(history[:1])
            if history:
                record_ids = {item.get("record_id") for item in history}
                self.pictures.extend(item for item in pictures if item.get("record_id") in record_ids)
                self.evidence.extend(item for item in smart if item.get("record_id") in record_ids)
        self.add_person_associations(history)
        self.add_person_associations(self.rows(tables, "event_record_info"))
        self.add_person_associations(self.rows(tables, "event_person_list"))
        self.send_next_filter_or_thumbnails()

    def skip_optional_roster(self) -> None:
        """Continue event collection when a firmware does not expose its face roster."""
        if self.phase == "roster":
            self.phase = "initial"
            self.send_event_initial()

    def send_next_filter_or_thumbnails(self) -> None:
        while self.pending_filters:
            serial = self.pending_filters.pop(0)
            if serial in self.queried_filters:
                continue
            self.queried_filters.add(serial)
            self.oracle.send(
                build_event_query(
                    self.account_id,
                    self.archive_start,
                    self.end_seconds,
                    self.next_segment(),
                    serial,
                    transaction=self.next_transaction(),
                )
            )
            return
        if not self.ai_table_attempted and self.records:
            self.ai_table_attempted = True
            self.ai_table_status = "pending"
            self.phase = "event_people"
            self.ai_table_transaction = self.next_transaction()
            self.oracle.send(build_table_query(self.account_id, "event_person_list", self.next_segment(), self.ai_table_transaction))
            self.ai_table_timer = asyncio.get_running_loop().call_later(3, self.skip_event_people)
            return
        if self.records and not self.events and not self.combined_ai_attempted:
            self.send_combined_ai()
            return
        self.phase = "thumbnails"
        # The compatibility inventory can lag a camera's move to this Pro. The
        # station's own authenticated table is authoritative for observed covers.
        targets = sorted(self.latest)[:MAX_RESULT_RECORDS]
        for serial in targets:
            record = self.latest.get(serial)
            path = record.get("thumb_path") if isinstance(record, dict) else None
            if isinstance(path, str) and path and len(path) <= 4096:
                self.thumbnail_queue.append((serial, path))
        # File reads are optional: keep an unresponsive cover batch from
        # discarding an already successful recording/roster query.
        if self.thumbnail_queue:
            self.thumbnail_budget_timer = asyncio.get_running_loop().call_later(6, self.finish_thumbnails)
        self.send_next_thumbnail()

    def skip_event_people(self) -> None:
        """An optional identity read cannot discard successful recording metadata."""
        if self.phase == "event_people":
            self.ai_table_status = "timed_out"
            if self.ai_table_timer is not None:
                self.ai_table_timer.cancel()
                self.ai_table_timer = None
            self.pending_transaction = None
            self.phase = "filters"
            self.send_next_filter_or_thumbnails()

    def finish_thumbnails(self) -> None:
        if self.thumbnail_budget_timer is not None:
            self.thumbnail_budget_timer.cancel()
            self.thumbnail_budget_timer = None
        for timer in self.thumbnail_timeouts.values():
            timer.cancel()
        self.thumbnail_timeouts.clear()
        self.thumbnail_by_path.clear()
        self.thumbnail_queue.clear()
        self.done.set()

    def send_next_thumbnail(self) -> None:
        while self.thumbnail_queue and len(self.thumbnail_by_path) < MAX_THUMBNAIL_IN_FLIGHT:
            serial, path = self.thumbnail_queue.pop(0)
            if path in self.thumbnail_by_path:
                continue
            self.thumbnail_by_path[path] = serial
            self.oracle.send(build_command(self.account_id, 1308, [{"file": path}], self.next_segment()))
            self.thumbnail_timeouts[path] = asyncio.get_running_loop().call_later(
                THUMBNAIL_RESPONSE_SECONDS,
                self.thumbnail_timed_out,
                path,
            )
        if not self.thumbnail_queue and not self.thumbnail_by_path:
            self.finish_thumbnails()

    def thumbnail_timed_out(self, path: str) -> None:
        """Release one unresponsive file request without blocking other evidence."""
        self.thumbnail_by_path.pop(path, None)
        handle = self.thumbnail_timeouts.pop(path, None)
        if handle is not None:
            handle.cancel()
        self.send_next_thumbnail()

    def add_thumbnail(self, payload: bytes) -> None:
        self.thumbnail_responses += 1
        try:
            value = json.loads(payload.split(b"\0", 1)[0])
            if not isinstance(value, dict) or not isinstance(value.get("file"), str):
                return
            path = value.get("file")
            content = value.get("content")
            serial = self.thumbnail_by_path.pop(path, None)
            handle = self.thumbnail_timeouts.pop(path, None)
            if handle is not None:
                handle.cancel()
            if serial:
                self.thumbnail_matches += 1
            if serial and isinstance(content, str) and 1000 < len(content) <= (MAX_IMAGE_BYTES * 4 // 3) + 16:
                # Firmware inserts line whitespace into larger Base64 payloads.
                # Decode permissively, then enforce a strict size and image-magic
                # allowlist before the bytes can enter the cache.
                encoded = content.split(",", 1)[1] if content.startswith("data:") and "," in content else content
                encoded = "".join(encoded.split())
                encoded += "=" * (-len(encoded) % 4)
                decoded = base64.urlsafe_b64decode(encoded)
                self.thumbnail_decoded += 1
                if len(decoded) <= MAX_IMAGE_BYTES and (
                    decoded.startswith(b"\xff\xd8\xff")
                    or decoded.startswith(b"\x89PNG\r\n\x1a\n")
                    or (decoded.startswith(b"RIFF") and decoded[8:12] == b"WEBP")
                ):
                    record = self.latest.get(serial)
                    if record is not None and record.get("thumb_path") == path:
                        record["thumb_data"] = base64.b64encode(decoded).decode("ascii")
                        self.thumbnail_images += 1
        except (ValueError, TypeError, json.JSONDecodeError):
            pass
        self.send_next_thumbnail()

    def result(self) -> dict[str, Any]:
        by_id: dict[Any, dict[str, Any]] = {}
        for record in [*self.records, *self.latest.values()]:
            identity = record.get("record_id")
            by_id[identity if identity is not None else id(record)] = record
        selected_records = list(by_id.values())[:MAX_RESULT_RECORDS]
        selected_ids = {item.get("record_id") for item in selected_records}
        selected_pictures = [item for item in self.pictures if item.get("record_id") in selected_ids][
            :MAX_RESULT_RECORDS
        ]
        selected_evidence = [item for item in self.evidence if item.get("record_id") in selected_ids][
            :MAX_RESULT_RECORDS
        ]
        return {
            "record_list": selected_records,
            "eventRecordList": self.events[:MAX_RESULT_RECORDS],
            "recordPictureList": selected_pictures,
            "evidenceRecordList": selected_evidence,
            "personBasicInfoList": self.people[:MAX_PERSON_RECORDS],
        }


class ImageCollector(EventCollector):
    """One already-recorded image via the verified RTC 1308 file command."""

    def __init__(self, config: dict[str, Any], oracle: Oracle) -> None:
        file = config.get("file")
        if (not isinstance(file, str) or not 1 <= len(file) <= 1024
                or ".." in file or any(ch in file for ch in ("\\", "\0", "\n", "\r"))
                or "://" in file):
            raise ValueError("Invalid Pro evidence image path")
        super().__init__(config, oracle)
        self.file = file
        self.phase = "images"
        self.latest = {file: {"thumb_path": file}}
        self.thumbnail_queue = [(file, file)]

    def send_initial(self) -> None:
        self.thumbnail_queue.clear()
        self.thumbnail_by_path[self.file] = self.file
        self.oracle.send(build_command(self.account_id, 1308, [{"file": self.file}], self.next_segment()))
        self.thumbnail_timeouts[self.file] = asyncio.get_running_loop().call_later(
            15, self.thumbnail_timed_out, self.file)

    def diagnostic_outcome(self, started: bool) -> str:
        if self.thumbnail_images:
            return "image_received"
        if self.thumbnail_matches:
            return "invalid_image"
        if self.thumbnail_responses:
            return "unmatched_reply"
        return "no_reply" if started else "before_request"

    def result(self) -> dict[str, Any]:
        content = self.latest.get(self.file, {}).get("thumb_data")
        if not content:
            raise RuntimeError("Pro returned no stored evidence image")
        return {"image": {"data": content}}


class SnapshotCollector(EventCollector):
    """One explicit Pro still; holds no retained video and always releases its play slot."""

    def __init__(self, config: dict[str, Any], oracle: Oracle) -> None:
        import av

        channel = config.get("cameraChannel")
        if type(channel) is not int or not 0 <= channel <= 254:
            raise ValueError("Invalid Pro camera channel")
        super().__init__(config, oracle)
        self.channel = channel
        self.phase = "snapshot"
        self.start_sent = False
        self.start_accepted = False
        self.start_refused = False
        self.stop_sent = False
        self.start_segment = 0
        self.media_frames = 0
        self.media_packets_seen = 0
        self.image: bytes | None = None
        self.captured_at: str | None = None
        self.decoder_codec = "hevc"
        self.decoder = av.CodecContext.create(self.decoder_codec, "r")
        self.media_profiles: set[tuple[int, int, int, int]] = set()
        self.decoder.thread_count = 1

    def send_initial(self) -> None:
        self.start_segment = self.next_segment()
        self.oracle.send(build_live_command(self.account_id, self.channel, self.start_segment))
        self.start_sent = True

    def add_ack(self, frame: bytes, link: int) -> None:
        if not self.start_sent or link != 1 or len(frame) < 20 or not frame[14] or frame[11] != self.start_segment:
            return
        if struct.unpack_from("<H", frame, 4)[0] != 1350:
            return
        declared = struct.unpack_from("<I", frame, 6)[0]
        if declared < 4 or declared > len(frame) - 16:
            return
        if struct.unpack_from("<i", frame, 16)[0] != 0:
            self.start_refused = True
            self.error = RuntimeError("HomeBase Pro refused the snapshot start")
            self.done.set()
        else:
            self.start_accepted = True

    def _decode(self, data: bytes, codec: str) -> bytes | None:
        import av

        try:
            if codec != self.decoder_codec:
                self.decoder = av.CodecContext.create(codec, "r")
                self.decoder.thread_count = 1
                self.decoder_codec = codec
            frames = self.decoder.decode(av.Packet(data))
        except av.FFmpegError:
            return None
        return encode_live_still(frames[0]) if frames else None

    async def add_media(self, frame: bytes, link: int) -> None:
        if self.done.is_set() or not self.start_sent:
            return
        # Header-only diagnostics explain rejected firmware variants without
        # logging camera pixels, identifiers, or arbitrary packet contents.
        if link == 5 and len(frame) >= 38 and frame[:4] == b"XZYH" and struct.unpack_from("<H", frame, 4)[0] == 1300:
            width, height = struct.unpack_from("<HH", frame, 26)
            profile = (frame[12], frame[21], width, height)
            if profile not in self.media_profiles and len(self.media_profiles) < 3:
                self.media_profiles.add(profile)
                log(f"RTC still media header: channel={profile[0]}, codec={profile[1]}, size={width}x{height}")
        media = parse_live_media(frame, link)
        if media is None:
            return
        self.media_frames += 1
        if self.media_frames > 120:
            self.error = RuntimeError("HomeBase Pro snapshot frame budget exhausted")
            self.done.set()
            return
        try:
            image = await asyncio.to_thread(self._decode, media, "h264" if frame[21] == 0 else "hevc")
        except Exception as error:
            self.error = RuntimeError("HomeBase Pro snapshot decoding failed")
            self.error.__cause__ = error
            self.done.set()
            return
        if image:
            self.image = image
            self.captured_at = datetime.now(timezone.utc).isoformat()
            self.done.set()

    def stop(self) -> None:
        # A refused start owns no play slot and must not stop somebody else's view.
        if not self.start_sent or self.start_refused or self.stop_sent:
            return
        self.stop_sent = True
        self.oracle.send(build_live_command(self.account_id, self.channel, self.next_segment(), stop=True))

    def result(self) -> dict[str, Any]:
        if not self.image:
            raise RuntimeError("HomeBase Pro did not deliver a snapshot")
        return {"snapshot": {"data": base64.b64encode(self.image).decode(),
                             "mimeType": "image/jpeg", "capturedAt": self.captured_at}}


class LiveCollector(SnapshotCollector):
    """Explicit, bounded Pro video on the same play slot as a still capture."""

    def __init__(self, config, oracle):
        super().__init__({**config, "startSeconds": 0, "endSeconds": 0, "count": 1}, oracle)
        self.first_frame = asyncio.Event()
        self.pending = bytearray()
        self.video_profile = None
        self.allow_resolution_change = config.get("cameraModel") in {"T8417", "T8419", "T8214", "T8222-Z", "T8134", "T8173"}
        self.resolution_changed = False
        self.profile_rejected = False

    async def add_media(self, frame, link):
        if self.done.is_set() or not self.start_sent:
            return
        media = parse_live_media(frame, link)
        if media is None:
            return
        codec = frame[21]
        width, height = struct.unpack_from("<HH", frame, 26)
        if width < 16 or height < 16:
            return
        profile = (codec, width, height)
        self.media_frames += 1
        if self.first_frame.is_set():
            if profile != self.video_profile:
                if not self.allow_resolution_change or codec != self.video_profile[0]:
                    self.profile_rejected = True
                    self.error = RuntimeError("HomeBase Pro changed the live video profile")
                    self.done.set()
                    return
                # The relay detects dimensions from the elementary stream. The
                # HomeBase packet dimensions are not a decoder configuration.
                self.resolution_changed = True
                self.video_profile = profile
            sys.stdout.buffer.write(media)
            sys.stdout.buffer.flush()
            return
        if self.video_profile != profile:
            self.pending.clear()
            self.video_profile = profile
        self.pending.extend(media)
        if len(self.pending) > 4 * 1024 * 1024 or self.media_frames > 120:
            self.error = RuntimeError("HomeBase Pro live video startup exceeded its frame budget")
            self.done.set()
            return
        codec_name = "h264" if codec == 0 else "hevc"
        # Reuse the decodable-frame check before handing the stream to HA.
        if await asyncio.to_thread(self._decode, media, codec_name):
            sys.stdout.buffer.write(struct.pack("<4sBHH", b"PRLV", codec, width, height))
            sys.stdout.buffer.write(self.pending)
            sys.stdout.buffer.flush()
            self.pending.clear()
            self.first_frame.set()


async def wait_for_live_view(collector, has_offer, has_relay):
    startup = asyncio.create_task(wait_for_c31_connection(collector, has_offer, has_relay))
    first_frame = asyncio.create_task(collector.first_frame.wait())
    try:
        completed, _ = await asyncio.wait({startup, first_frame}, timeout=27, return_when=asyncio.FIRST_COMPLETED)
        if startup in completed:
            await startup
            return
        if first_frame not in completed:
            raise RuntimeError("HomeBase Pro live video did not deliver a decodable frame")
        try:
            await asyncio.wait_for(collector.done.wait(), timeout=60)
        except asyncio.TimeoutError:
            pass
    finally:
        for task in (startup, first_frame):
            task.cancel()
        await asyncio.gather(startup, first_frame, return_exceptions=True)


def recording_protocol():
    import importlib.util
    from pathlib import Path
    spec = importlib.util.spec_from_file_location("baiamonte_pro_recording", Path(__file__).with_name("pro_recording.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class RecordingConnectionUnavailable(RuntimeError):
    """An owned recording call ended before any playback command was sent."""


class RecordingDtlsUnavailable(RecordingConnectionUnavailable):
    """ICE connected but the secure channel failed before playback dispatch."""

    def __init__(self, reason: str, *, retry_dtls12: bool = False) -> None:
        super().__init__(reason)
        self.retry_dtls12 = retry_dtls12


class C31ConnectionUnavailable(RuntimeError):
    """The relay was granted, but the RTC command could not be dispatched."""


class SnapshotDtlsUnavailable(RuntimeError):
    """The nominated still relay could not finish DTLS before capture dispatch."""


def snapshot_dtls_retry_allowed(start_sent: bool, local_type: int, counts: dict[str, int]) -> bool:
    return (not start_sent and local_type == ICE_CANDIDATE_TYPE["relay"]
            and counts["dtls_role_client"] == 1 and counts["dtls_failed"] == 1
            and counts["dtls_fingerprint_rejected"] == 0 and counts["dtls_fatal_alert_read"] == 50)


def snapshot_deadline_error(ice_established: bool, local_type: int, counts: dict[str, int]) -> RuntimeError:
    if counts["dtls_fingerprint_rejected"]:
        return RuntimeError("HomeBase Pro still DTLS fingerprint mismatch")
    if not ice_established:
        return C31ConnectionUnavailable("HomeBase Pro still ICE did not connect")
    if (local_type == ICE_CANDIDATE_TYPE["relay"] and counts["dtls_role_client"]
            and counts["dtls_connecting"] and not counts["dtls_fatal_alert_read"]):
        return SnapshotDtlsUnavailable("HomeBase Pro still relay DTLS did not finish")
    return RuntimeError("HomeBase Pro still command channel did not open after ICE connected")


async def wait_for_c31_connection(
    collector, has_offer, has_relay, *, deadline_error: Callable[[], RuntimeError] | None = None,
) -> None:
    try:
        await asyncio.wait_for(collector.done.wait(), timeout=12)
    except asyncio.TimeoutError:
        if has_relay() and not collector.start_sent:
            # Close dispatch before awaiting cleanup of this attempt. A late
            # channel-open may arrive while the owned call is being released.
            collector.done.set()
            if has_offer() and deadline_error is not None:
                raise deadline_error() from None
            reason = "command channel did not open" if has_offer() else "session offer did not arrive"
            raise C31ConnectionUnavailable(f"HomeBase Pro RTC {reason}") from None
        await collector.done.wait()


async def run_c31_snapshot(config, signalling_mode):
    for attempt in range(2):
        try:
            return await run(config, signalling_mode=signalling_mode)
        except SnapshotDtlsUnavailable:
            # The owned call is closed and no capture was sent. Keep the
            # signalling mode and relay transport that reached the handshake.
            if _pro_dtls12.get():
                raise
            await asyncio.sleep(1)
            token = _pro_dtls12.set(True)
            try:
                return await run(config, signalling_mode=signalling_mode)
            finally:
                _pro_dtls12.reset(token)
        except C31ConnectionUnavailable:
            if attempt:
                raise
            await asyncio.sleep(1)
            config = {**config, "_c31TcpRelay": True}
            signalling_mode = "scall" if signalling_mode == "call" else "call"


def recording_deadline_error(ice_connected: bool, counts):
    if counts["dtls_fingerprint_rejected"]:
        return RuntimeError("HomeBase Pro DTLS fingerprint mismatch")
    if ice_connected and counts["dtls_connecting"]:
        return RecordingDtlsUnavailable(
            "Stored-recording DTLS did not open before the deadline",
            retry_dtls12=bool(counts["dtls_role_client"]),
        )
    return RecordingConnectionUnavailable("Stored-recording connection did not open")


async def wait_for_recording(collector, handshake_in_progress=None, deadline_error=None):
    # Keep the original deadline for a peer that never reaches ICE. An ICE
    # connection still establishing DTLS/SCTP needs a short separate window.
    for _ in range(100):
        if collector.done.is_set():
            return
        if collector.start_sent:
            break
        await asyncio.sleep(0.25)
    if not collector.start_sent and not collector.done.is_set() and handshake_in_progress and handshake_in_progress():
        for _ in range(32):
            if collector.done.is_set() or collector.start_sent:
                break
            await asyncio.sleep(0.25)
    if not collector.start_sent and not collector.done.is_set():
        collector.startup_deadline_hit = True
        collector.error = (
            deadline_error() if deadline_error
            else RecordingConnectionUnavailable("Stored-recording connection did not open")
        )
        collector.done.set()
    await collector.done.wait()


async def run_recording_with_recovery(config):
    signalling_mode = os.environ.get("BAIAMONTE_PRO_SIGNALING_MODE", "scall")
    try:
        return await run(config, signalling_mode=signalling_mode)
    except RecordingConnectionUnavailable as exc:
        # run() has already closed its owned signalling/peer before raising.
        # Never repeat a sent, refused, or partly received playback request.
        log("Retrying stored-recording connection before command dispatch")
        await asyncio.sleep(1)
        if isinstance(exc, RecordingDtlsUnavailable):
            # Keep the ICE route that connected. The older saved reader sent a
            # complete gathered answer and an explicit scall acknowledgement.
            token = _pro_dtls12.set(exc.retry_dtls12)
            try:
                result = await run({**config, "_recordingGatheredAnswer": True}, signalling_mode=signalling_mode)
            finally:
                _pro_dtls12.reset(token)
        else:
            result = await run(
                {**config, "_recordingTcpRelay": True},
                signalling_mode="scall" if signalling_mode == "call" else "call",
            )
        return {**result, "recordingConnectionRetries": 1}


class RecordingCollector(EventCollector):
    """One stored event on an owned, serialized playback call; never a live view."""
    def __init__(self, config, oracle):
        super().__init__(config, oracle)
        protocol = recording_protocol()
        RecordingBuffer, recording_payload = protocol.RecordingBuffer, protocol.recording_payload
        self.record_id = config.get("recordId")
        recording_payload(self.record_id)
        self.channel = config.get("cameraChannel")
        if type(self.channel) is not int or not 0 <= self.channel <= 254:
            raise ValueError("Invalid Pro recording channel")
        self.buffer = RecordingBuffer(duration_ms=config.get("durationMs"), expected_frames=config.get("expectedFrames"))
        self.metadata_finish_task = None
        self.decoded_frames = None
        self.media_packets_seen = 0
        self.phase = "recording"
        self.start_sent = self.start_accepted = self.start_refused = self.stop_sent = False
        self.start_segment = 0
        self.startup_deadline_hit = False
        self.ack_error = 0
        self.end_markers = self.end_flag = self.end_link = self.end_channel = 0

    def send_initial(self):
        recording_command = recording_protocol().recording_command
        self.start_segment = self.next_segment()
        self.oracle.send(recording_command(self.record_id,
                                           self.channel, self.start_segment))
        self.start_sent = True

    def add_ack(self, frame, link):
        if link not in {0, 1} or len(frame) < 20 or frame[11] != self.start_segment:
            return
        if struct.unpack_from("<H", frame, 4)[0] != 1700:
            return
        result = struct.unpack_from("<i", frame, 16)[0]
        if result != 0:
            self.ack_error = min(abs(result), 1_000_000)
            self.start_refused = True
            self.error = RuntimeError("HomeBase Pro refused stored recording playback")
            self.done.set()
        else:
            self.start_accepted = True

    async def add_media(self, frame, link):
        if self.done.is_set() or not self.start_accepted:
            return
        try:
            if len(frame) >= 16 and struct.unpack_from("<H", frame, 4)[0] == 1303:
                self.end_markers += 1
                self.end_flag, self.end_link, self.end_channel = frame[14], link, frame[12]
            previous = len(self.buffer.profiles)
            self.buffer.add(frame, link)
            if len(self.buffer.profiles) > previous:
                log("RTC recording media profile: " + str(sorted(self.buffer.profiles)[-1]))
            if self.buffer.complete:
                self.done.set()
            elif self.buffer.metadata_complete() and self.metadata_finish_task is None:
                async def finish_retained_recording():
                    # Let already-delivered trailing frames drain before ending
                    # this owned playback, as the app's duration finish fallback.
                    await asyncio.sleep(0.75)
                    if self.done.is_set():
                        return
                    try:
                        self.stop()
                    except (BrokenPipeError, ConnectionError, RuntimeError):
                        pass
                    try:
                        self.buffer.mark_metadata_complete()
                    except ValueError as exc:
                        self.error = exc
                    self.done.set()
                self.metadata_finish_task = asyncio.create_task(finish_retained_recording())
        except (ValueError, RuntimeError) as exc:
            self.error = exc
            log("RTC recording media rejected: " + str(exc))
            self.done.set()

    def stop(self):
        recording_command = recording_protocol().recording_command
        if not self.start_accepted or self.start_refused or self.stop_sent:
            return
        self.stop_sent = True
        self.oracle.send(recording_command(self.record_id,
                                           self.channel, self.next_segment(), stop=True))

    def validate(self):
        protocol = recording_protocol()
        diagnostics = {
            "decode_attempted": 1, "decoded_frames": 0, "decode_error": 0,
            "media_packets": self.buffer.packets, "distinct_frames": len(self.buffer.frame_timestamps),
            "expected_frames": self.buffer.expected_frames or 0,
            "expected_duration_ms": self.buffer.expected_duration_ms or 0,
            "complete": int(self.buffer.complete),
            "first_pts_ms": self.buffer.first_pts if 0 <= (self.buffer.first_pts or 0) <= 120000 else 0,
            "pts_absolute": int((self.buffer.first_pts or 0) > 120000),
            **protocol.nal_counts(self.buffer.video, self.buffer.codec),
        }
        try:
            self.decoded_frames = protocol.validate_recording(
                self.buffer.video, self.buffer.codec, len(self.buffer.frame_timestamps), self.buffer.expected_frames,
                packet_sizes=self.buffer.packet_sizes)
            if getattr(self.buffer, "metadata_count_tolerance", False) and self.decoded_frames != len(self.buffer.frame_timestamps):
                raise protocol.RecordingDecodeError(3, self.decoded_frames)
            diagnostics["decoded_frames"] = self.decoded_frames
        except protocol.RecordingDecodeError as error:
            diagnostics.update(decoded_frames=error.decoded, decode_error=error.code)
            raise
        finally:
            log("Pro recording diagnostics: " + json.dumps({"phase": "recording", "counts": diagnostics}))

    def result(self):
        result = self.buffer.result(self.record_id, self.channel)
        if self.decoded_frames is None:
            raise RuntimeError("Stored recording decode validation is missing")
        result["recording"]["decodedFrames"] = self.decoded_frames
        return result


async def sign_token(url: str, headers: dict[str, str]) -> str:
    async with aiohttp.ClientSession() as session:
        async with session.get(url, headers=headers, timeout=aiohttp.ClientTimeout(total=20), allow_redirects=False) as response:
            raw = (await response.text()).strip()
            try:
                body = json.loads(raw)
            except json.JSONDecodeError:
                body = raw
            token = body.get("data") if isinstance(body, dict) else body if isinstance(body, str) else None
            if response.status != 200 or not isinstance(token, str) or not token:
                raise RuntimeError("HomeBase Pro WebRTC sign request was rejected")
            if len(token) > 4096 or re.fullmatch(r"[A-Za-z0-9._~+/%=-]{8,4096}", token) is None:
                raise RuntimeError("HomeBase Pro WebRTC sign response was invalid")
            return token


async def run(config: dict[str, Any], *, signalling_mode: str | None = None) -> dict[str, Any]:
    signalling_mode = signalling_mode or os.environ.get("BAIAMONTE_PRO_SIGNALING_MODE", "scall")
    if signalling_mode not in {"scall", "call"}:
        raise ValueError("Unsupported Pro signalling mode")
    persistent_path = config.get("persistentPath")
    if not isinstance(persistent_path, str) or not persistent_path:
        raise ValueError("Persistent session path is required")
    with open(persistent_path, encoding="utf8") as stream:
        persistent = json.load(stream)
    mega = persistent.get("megaApi") if isinstance(persistent.get("megaApi"), dict) else {}
    token = mega.get("cloud_token") or persistent.get("cloud_token")
    user_id = mega.get("user_id") or (persistent.get("httpApi") or {}).get("user_id")
    station_serial = config.get("stationSn")
    if not all(isinstance(item, str) and item for item in (token, user_id, station_serial, config.get("accountId"))):
        raise RuntimeError("HomeBase Pro event authentication is incomplete")

    country = str(config.get("region") or "US").upper()
    region = (await discover_portal_region(country)).upper()
    log(f"RTC service region: {region}")
    websocket_url, sign_url = smart_urls(station_serial, region)
    headers = {
        "X-Auth-Token": token,
        "GToken": hashlib.md5(user_id.encode(), usedforsecurity=False).hexdigest(),
        "App-Name": "eufy_mega",
        "Model-Type": "WEB",
        "Web-Country": country,
        "User-Agent": USER_AGENT,
        "Origin": "https://security.eufy.com",
        "Referer": "https://security.eufy.com/",
    }
    signed = await sign_token(sign_url, headers)
    log("RTC sign accepted")
    oracle = Oracle(recording=config.get("mode") == "recording")
    # Validate capture mode and codec availability before starting a worker.
    collector = (RecordingCollector(config, oracle) if config.get("mode") == "recording" else
                 LiveCollector(config, oracle) if config.get("mode") == "live" else
                 SnapshotCollector(config, oracle) if config.get("mode") == "snapshot" else
                 ImageCollector(config, oracle) if config.get("mode") == "image" else EventCollector(config, oracle))
    try:
        await oracle.start()
    except BaseException:
        await oracle.close()
        raise
    rtc_config = RTCConfiguration(iceServers=[])
    peer = RTCPeerConnection(rtc_config)
    channels: dict[str, Any] = {}
    connected = False
    command_open = False
    started = False
    capture_keepalive: asyncio.Task | None = None
    signalling_authorized = relay_granted = offer_received = answer_sent = call_acknowledged = False
    offer_full_sdp = answer_full_sdp = local_trickle_complete = False
    remote_candidate = candidate_rejected = 0
    remote_inline_candidates = local_candidates = local_relay_candidates = 0
    ice_established = False
    selected_local_type = selected_remote_type = 0
    t8173_still = config.get("mode") == "snapshot" and config.get("cameraModel") == "T8173"
    portal_live = isinstance(collector, LiveCollector) and config.get("cameraModel") in {"T8417", "T8419", "T8214", "T8222-Z", "T8134", "T8173"}
    portal_relay = t8173_still or portal_live
    wait_for_live_signalling = portal_live and config.get("cameraModel") == "T8214"
    remote_hangup = False
    recording_remote_counts = {
        f"remote_{source}_{kind}": 0
        for source in ("inline", "trickle")
        for kind in ("received", "rejected", *RECORDING_REMOTE_TYPES)
    }
    prefer_tcp_relay = (
        isinstance(collector, SnapshotCollector) and config.get("_c31TcpRelay") is True
    ) or (
        isinstance(collector, RecordingCollector) and config.get("_recordingTcpRelay") is True
    )

    def maybe_start() -> None:
        nonlocal started, capture_keepalive
        if connected and command_open and not started and not collector.done.is_set():
            if wait_for_live_signalling and not (call_acknowledged and local_trickle_complete):
                return
            if portal_relay and selected_datachannel_pair(peer)[0] != ICE_CANDIDATE_TYPE["relay"]:
                collector.error = RuntimeError("HomeBase Pro did not select its mandatory local relay")
                collector.done.set()
                return
            started = True
            if isinstance(collector, (SnapshotCollector, RecordingCollector)):
                collector.send_initial()
                async def keep_live_slot() -> None:
                    while not collector.done.is_set():
                        await asyncio.sleep(25)
                        channel = channels.get("WebrtcDataChannel")
                        if channel is None or channel.readyState != "open":
                            return
                        try:
                            channel.send(bytes.fromhex("0009000010000000000000006300000000000000585a5948730400000000000000000002"))
                        except (ConnectionError, RuntimeError):
                            return
                capture_keepalive = asyncio.create_task(keep_live_slot())
                return
            oracle.send(build_command(collector.account_id, 9100, {}, collector.next_segment()))

            async def delayed_query() -> None:
                await asyncio.sleep(1)
                collector.send_initial()

                # HomeBase Pro firmware variants may silently ignore the
                # optional face-roster table instead of returning an error.
                # Keep evidence responsive and let a late roster reply merge
                # safely through add_response().
                await asyncio.sleep(ROSTER_RESPONSE_SECONDS)
                collector.skip_optional_roster()

            asyncio.create_task(delayed_query())

    def send_packet(packet: bytes) -> None:
        channel = channels.get("WebrtcDataChannel")
        if channel and channel.readyState == "open":
            channel.send(packet)

    oracle.send_packet = send_packet

    def attach(channel) -> None:
        @channel.on("open")
        def opened() -> None:
            nonlocal command_open
            if channel.label == "WebrtcDataChannel":
                command_open = True
                log("RTC command channel open")
                maybe_start()

        @channel.on("message")
        def message_received(message) -> None:
            packet = bytes(message) if isinstance(message, (bytes, bytearray)) else str(message).encode()
            if packet.startswith(b"PTCS"):
                oracle.receive(packet)
            elif oracle.recording:
                oracle.non_ptcs_messages += 1
                oracle.non_ptcs_bytes += len(packet)

    @peer.on("datachannel")
    def data_channel(channel) -> None:
        attach(channel)

    @peer.on("iceconnectionstatechange")
    def ice_connection_changed() -> None:
        nonlocal ice_established, selected_local_type, selected_remote_type
        if peer.iceConnectionState in {"connected", "completed"}:
            ice_established = True
            if portal_relay:
                selected_local_type, selected_remote_type = selected_datachannel_pair(peer)

    @peer.on("connectionstatechange")
    async def connection_changed() -> None:
        nonlocal connected
        if peer.connectionState == "connected":
            log("RTC peer connected")
            connected = True
            maybe_start()
        elif peer.connectionState in {"failed", "closed"} and not collector.done.is_set():
            collector.error = RuntimeError("HomeBase Pro WebRTC connection closed")
            if t8173_still and not collector.start_sent:
                counts = recording_transport_counts(peer)
                if snapshot_dtls_retry_allowed(collector.start_sent, selected_datachannel_pair(peer)[0], counts):
                    collector.error = SnapshotDtlsUnavailable("HomeBase Pro relay rejected the still DTLS handshake")
                elif (relay_granted and offer_received and not ice_established
                      and peer.iceConnectionState == "failed" and not counts["dtls_fingerprint_rejected"]):
                    collector.error = C31ConnectionUnavailable("HomeBase Pro still ICE failed before connecting")
            elif isinstance(collector, RecordingCollector) and not collector.start_sent:
                counts = recording_transport_counts(peer)
                if counts["dtls_fingerprint_rejected"]:
                    collector.error = RuntimeError("HomeBase Pro DTLS fingerprint mismatch")
                elif counts["dtls_failed"] and peer.iceConnectionState in {"connected", "completed"}:
                    # TLS alert 50 (decode_error) was sent by the HomeBase before
                    # it presented a fingerprint. Try the prior protocol version
                    # for this recording retry while retaining secure DTLS.
                    collector.error = RecordingDtlsUnavailable(
                        "Stored-recording DTLS failed before command dispatch",
                        retry_dtls12=bool(counts["dtls_role_client"] and counts["dtls_fatal_alert_read"] == 50),
                    )
            collector.done.set()

    async def consume_frames() -> None:
        while not collector.done.is_set():
            link, frame = await oracle.frames.get()
            if len(frame) < 16 or frame[:4] != b"XZYH":
                continue
            if isinstance(collector, (SnapshotCollector, RecordingCollector)):
                collector.add_ack(frame, link)
                media_links = {2, 4, 5} if isinstance(collector, RecordingCollector) else {5}
                media_commands = {1300, 1302} if isinstance(collector, RecordingCollector) else {1300}
                if link in media_links and struct.unpack_from("<H", frame, 4)[0] in media_commands:
                    collector.media_packets_seen += 1
                if not collector.done.is_set():
                    await collector.add_media(frame, link)
                continue
            command = struct.unpack_from("<H", frame, 4)[0]
            payload = frame[16:]
            if command == 1350 and len(payload) >= 4:
                result = struct.unpack_from("<i", payload, 0)[0]
                if result < 0:
                    collector.error = RuntimeError(f"HomeBase Pro rejected command ({result})")
                    collector.done.set()
            elif command == 1306:
                try:
                    response = json.loads(payload.split(b"\0", 1)[0])
                    if not isinstance(response, dict):
                        continue
                    collector.add_response(response)
                except (ValueError, TypeError, json.JSONDecodeError) as error:
                    collector.error = RuntimeError("HomeBase Pro returned invalid event data")
                    collector.error.__cause__ = error
                    collector.done.set()
            elif command == 1308:
                collector.add_thumbnail(payload)

    consumer = asyncio.create_task(consume_frames())
    heartbeat: asyncio.Task | None = None
    session_id = signed
    subscription = {
        "region": region,
        "type": "NVR",
        "sn": station_serial,
        "token": token,
        "gtoken": headers["GToken"],
        "sign": signed,
        "appName": "eufy_mega",
        "modelType": "WEB",
    }
    subprotocol = base64.urlsafe_b64encode(json.dumps(subscription, separators=(",", ":")).encode()).decode().rstrip("=")

    try:
        async with websockets.connect(
            websocket_url,
            subprotocols=["v1", subprotocol],
            additional_headers={"Origin": "https://security.eufy.com"},
            user_agent_header=USER_AGENT,
            max_size=4 * 1024 * 1024,
        ) as websocket:
            log("RTC signalling open")
            signal = Signal(websocket, station_serial, session_id, config["accountId"], token,
                            compatibility=os.environ.get("BAIAMONTE_PRO_SESSION_COMPATIBILITY") == "1")
            await signal.join()
            answered = False
            pending_candidates: list[str] = []
            seen_candidates: set[str] = set()
            remote_description = {"mid": "2", "index": 0}

            async def heartbeat_loop() -> None:
                await asyncio.sleep(0.5)
                packet = build_heartbeat()
                while not collector.done.is_set():
                    channel = channels.get("WebrtcDataChannel")
                    if channel and channel.readyState == "open":
                        channel.send(packet)
                    await asyncio.sleep(10)

            async def add_candidate(value: str) -> None:
                nonlocal remote_candidate, candidate_rejected
                if value in seen_candidates or len(seen_candidates) >= 128:
                    return
                seen_candidates.add(value)
                if portal_relay or (prefer_tcp_relay and isinstance(collector, RecordingCollector)):
                    candidate = recording_relay_remote(value, recording_remote_counts, "trickle")
                    if candidate is None:
                        candidate_rejected += 1
                        return
                else:
                    try:
                        candidate = candidate_from_sdp(value.split(":", 1)[1])
                    except (ValueError, AssertionError, IndexError):
                        candidate_rejected += 1
                        return
                candidate.sdpMid = remote_description["mid"]
                candidate.sdpMLineIndex = remote_description["index"]
                await peer.addIceCandidate(candidate)
                remote_candidate += 1

            answer_task: asyncio.Task | None = None

            async def complete_answer(answer, full_offer: bool) -> None:
                nonlocal answer_sent, answer_full_sdp, heartbeat, local_candidates, local_relay_candidates, local_trickle_complete
                saved_playback = isinstance(collector, RecordingCollector)

                async def send_answer(sdp: str) -> None:
                    nonlocal answer_sent, answer_full_sdp
                    ufrag, password, fingerprint, _ = local_ice(sdp)
                    full_answer = signalling_mode == "call" if portal_relay else full_offer
                    setup = compact_answer_setup(sdp) if portal_relay or (saved_playback and not full_answer) else "active"
                    await signal.action(
                        "info",
                        {
                            "timestamp": int(time.time()),
                            "account": signal.account(),
                            "sdp": sdp if full_answer else json.dumps(
                                {
                                    "ice": {
                                        "ufrag": ufrag,
                                        "pwd": password,
                                        "fingerprint": fingerprint.upper(),
                                        "fingerprint_type": "sha-256",
                                    },
                                    "setup": setup,
                                }
                            ),
                        },
                    )
                    answer_sent = True
                    answer_full_sdp = full_answer

                if portal_relay or (saved_playback and config.get("_recordingGatheredAnswer") is not True):
                    # The portal sends the generated answer before local ICE completes.
                    # A CALL 200 already received its own signalling acknowledgement.
                    await send_answer_while_gathering(peer, answer, send_answer)
                else:
                    await peer.setLocalDescription(answer)
                    if signalling_mode == "scall":
                        await signal.action("ack", {})
                    await send_answer(peer.localDescription.sdp)

                _, _, _, candidates = local_ice(peer.localDescription.sdp)
                for candidate in candidates:
                    await signal.action(
                        "info",
                        {"timestamp": int(time.time()), "account": signal.account(), "candidate": candidate},
                    )
                    local_candidates += 1
                    local_relay_candidates += int(" typ relay" in candidate)
                if portal_relay:
                    await signal.action("info", {
                        "timestamp": int(time.time()), "account": signal.account(), "candidate": "",
                    })
                    local_trickle_complete = True
                    if wait_for_live_signalling:
                        maybe_start()
                heartbeat = asyncio.create_task(heartbeat_loop())

            def answer_finished(task: asyncio.Task) -> None:
                if task.cancelled():
                    return
                if task.exception() is not None and not collector.done.is_set():
                    collector.error = RuntimeError("HomeBase Pro WebRTC connection closed")
                    collector.done.set()

            async def receive_signals() -> None:
                nonlocal answered, answer_task, remote_hangup
                nonlocal signalling_authorized, relay_granted, offer_received, offer_full_sdp, remote_inline_candidates
                nonlocal call_acknowledged
                async for raw in websocket:
                    inner, data = parse_signal(raw)
                    if not isinstance(inner, dict):
                        continue
                    if inner.get("action") == 3 and inner.get("dataType") == "hangup":
                        remote_hangup = True
                        saved_playback = isinstance(collector, RecordingCollector)
                        should_release = signalling_mode == "scall" or (
                            saved_playback and inner.get("sessionId") == signal.session_id
                            and inner.get("sn") == signal.station_serial
                        )
                        if not command_open and should_release:
                            log("RTC hub hung up before the command channel opened")
                            error_type = RecordingConnectionUnavailable if saved_playback and not collector.start_sent else RuntimeError
                            collector.error = error_type("HomeBase Pro ended the call before its command channel opened")
                            collector.done.set()
                            return
                    if inner.get("action") == 1:
                        code = inner.get("code", 200)
                        if type(code) is int and code not in {0, 200}:
                            log(f"RTC signalling authorization refused: status={code}")
                            collector.error = RuntimeError("HomeBase Pro refused RTC signalling authorization")
                            collector.done.set()
                            return
                        signalling_authorized = True
                        log("RTC signalling authorization accepted")
                        await signal.action(signalling_mode, {})
                    elif inner.get("action") == 3 and isinstance(data, dict):
                        if (inner.get("dataType") in {"scall", "call"} and
                                data.get("status") in {100, 200} and not answered):
                            # The relay grant can accompany either call response. Apply a valid
                            # grant before aiortc creates ICE, and keep it on a bare acceptance.
                            servers = pro_turn_servers(data.get("turn"), prefer_tcp=prefer_tcp_relay)
                            if servers:
                                rtc_config.iceServers = servers
                                relay_granted = True
                        if inner.get("dataType") in {"scall", "call"} and data.get("status") == 200:
                            await signal.action("ack", {})
                            call_acknowledged = True
                            log("RTC accepted call acknowledged")
                            if wait_for_live_signalling:
                                maybe_start()
                        if inner.get("dataType") in {"scall", "call"} and data.get("status") in {408, 486}:
                            status = int(data["status"])
                            log(f"RTC session refused: status={status}")
                            collector.error = RuntimeError("HomeBase Pro RTC session is busy or timed out")
                            collector.done.set()
                            return
                        if (inner.get("dataType") != "info" and data.get("format") not in {"SDP", "CANDIDATE"}
                                and not (inner.get("dataType") in {"scall", "call"} and data.get("status") == 200
                                         and data.get("sdp"))):
                            continue
                        offer, candidate = pro_call_info(data)
                        if offer and not answered:
                            offer_received = True
                            log("RTC offer received")
                            answered = True
                            remote_sdp, full_offer = pro_offer_sdp(
                                offer, preserve_setup=isinstance(collector, RecordingCollector),
                                portal_still=portal_relay,
                            )
                            offer_full_sdp = full_offer
                            relay_only = portal_relay or (prefer_tcp_relay and isinstance(collector, RecordingCollector))
                            if relay_only:
                                if not relay_granted:
                                    operation = "live video" if portal_live else (
                                        "T8173 still" if t8173_still else "saved-playback"
                                    )
                                    raise RuntimeError(f"HomeBase Pro did not grant a {operation} relay")
                                remote_sdp = recording_relay_sdp(remote_sdp, recording_remote_counts)
                            remote_inline_candidates = len(re.findall(r"(?m)^a=candidate:", remote_sdp))
                            mid, mline_index = pro_application_section(remote_sdp)
                            remote_description.update(mid=mid, index=mline_index)
                            await peer.setRemoteDescription(RTCSessionDescription(sdp=remote_sdp, type="offer"))
                            if relay_only:
                                require_local_relay(peer)
                            for label in ("WebrtcDataChannel", "audio", "idr", "video", "notify", "download"):
                                channels[label] = peer.createDataChannel(label)
                                attach(channels[label])
                            answer = await peer.createAnswer()
                            if isinstance(collector, RecordingCollector) or portal_relay:
                                # Gathering local TURN candidates can block setLocalDescription.
                                # Keep consuming remote trickle candidates on this same signed call.
                                answer_task = asyncio.create_task(complete_answer(answer, full_offer))
                                answer_task.add_done_callback(answer_finished)
                            else:
                                await complete_answer(answer, full_offer)
                            for queued_candidate in pending_candidates:
                                await add_candidate(queued_candidate)
                            pending_candidates.clear()
                        if isinstance(candidate, str) and len(candidate) <= 4096:
                            candidate = candidate.removeprefix("a=")
                            if not candidate.startswith("candidate:"):
                                continue
                            if answered and peer.remoteDescription is not None:
                                await add_candidate(candidate)
                            elif len(pending_candidates) < 64:
                                pending_candidates.append(candidate)

            receiver = asyncio.create_task(receive_signals())
            def signalling_finished(task: asyncio.Task) -> None:
                if not collector.done.is_set() and not task.cancelled():
                    collector.error = RuntimeError("HomeBase Pro signalling connection closed")
                    # Retrieve an exception so it cannot become an unhandled task warning.
                    collector.error.__cause__ = task.exception()
                    collector.done.set()
            receiver.add_done_callback(signalling_finished)
            try:
                if isinstance(collector, RecordingCollector):
                    def ice_connected() -> bool:
                        return peer.iceConnectionState in {"connected", "completed"}

                    await asyncio.wait_for(wait_for_recording(
                        collector,
                        lambda: ice_connected() and peer.connectionState in {"connecting", "connected"},
                        lambda: recording_deadline_error(ice_connected(), recording_transport_counts(peer)),
                    ), timeout=WEB_RECORDING_TRANSPORT_SECONDS)
                elif isinstance(collector, LiveCollector):
                    await wait_for_live_view(collector, lambda: offer_received, lambda: relay_granted)
                elif config.get("c31OfferRecovery") is True and isinstance(collector, SnapshotCollector):
                    def still_startup_error() -> RuntimeError:
                        return snapshot_deadline_error(
                            ice_established, selected_datachannel_pair(peer)[0], recording_transport_counts(peer),
                        )

                    await wait_for_c31_connection(
                        collector, lambda: offer_received, lambda: relay_granted,
                        deadline_error=still_startup_error if t8173_still else None,
                    )
                else:
                    await collector.done.wait()
            finally:
                receiver.cancel()
                await asyncio.gather(receiver, return_exceptions=True)
                if answer_task is not None:
                    answer_task.cancel()
                    await asyncio.gather(answer_task, return_exceptions=True)
                # Match the SDK session shutdown: stop any play slot this worker
                # owns, then hang up its signed call while signalling is open.
                if isinstance(collector, (SnapshotCollector, RecordingCollector)):
                    try:
                        collector.stop()
                        await asyncio.sleep(0.15)
                    except (BrokenPipeError, ConnectionError, RuntimeError):
                        pass
                await release_pro_signalling(signal)
    finally:
        if capture_keepalive:
            capture_keepalive.cancel()
            await asyncio.gather(capture_keepalive, return_exceptions=True)
        if isinstance(collector, (SnapshotCollector, RecordingCollector)):
            try:
                collector.stop()
                # Let the framed stop leave the worker before closing DTLS.
                await asyncio.sleep(0.15)
            except (BrokenPipeError, ConnectionError, RuntimeError):
                pass
            if isinstance(collector, SnapshotCollector):
                if portal_relay:
                    local_type, remote_type = selected_datachannel_pair(peer)
                    if local_type:
                        selected_local_type, selected_remote_type = local_type, remote_type
                phase = "live" if portal_live else "snapshot"
                marker = "Pro web live diagnostics: " if phase == "live" else "Pro snapshot diagnostics: "
                log(marker + json.dumps({"phase": phase, "counts": {
                    "signalling_authorized": int(signalling_authorized),
                    "relay_granted": int(relay_granted),
                    "relay_tcp_preferred": int(prefer_tcp_relay),
                    "snapshot_relay_only": int(portal_relay),
                    "snapshot_dtls12_only": int(t8173_still and _pro_dtls12.get()),
                    "live_dtls12_only": int(phase == "live" and _pro_dtls12.get()),
                    "selected_local_candidate_type": selected_local_type,
                    "selected_remote_candidate_type": selected_remote_type,
                    "offer_received": int(offer_received),
                    "answer_sent": int(answer_sent),
                    "offer_full_sdp": int(offer_full_sdp),
                    "answer_full_sdp": int(answer_full_sdp),
                    "local_trickle_complete": int(local_trickle_complete),
                    "ice_connected": int(ice_established),
                    "peer_connected": int(connected),
                    "local_candidates": local_candidates,
                    "local_relay_candidates": local_relay_candidates,
                    "remote_inline_candidates": remote_inline_candidates,
                    "remote_trickle_candidates": remote_candidate,
                    "remote_trickle_rejected": candidate_rejected,
                    **recording_transport_counts(peer),
                    "command_open": int(command_open),
                    "remote_hangup": int(remote_hangup),
                    "start_sent": int(collector.start_sent),
                    "start_accepted": int(collector.start_accepted),
                    "start_refused": int(collector.start_refused),
                    "media_packets": collector.media_packets_seen,
                    "frames_consumed": collector.media_frames,
                    "decoded_frames": int(collector.first_frame.is_set() if isinstance(collector, LiveCollector) else collector.image is not None),
                    "stop_sent": int(collector.stop_sent),
                    **({
                        "live_call_acknowledged": int(call_acknowledged),
                        "live_resolution_changed": int(collector.resolution_changed),
                        "live_profile_rejected": int(collector.profile_rejected),
                        "live_peer_failed": int(peer.connectionState == "failed"),
                        "live_signalling_closed": int(
                            str(collector.error) == "HomeBase Pro signalling connection closed"
                        ),
                    } if phase == "live" else {}),
                }}))
        if isinstance(collector, RecordingCollector):
            if collector.metadata_finish_task is not None:
                collector.metadata_finish_task.cancel()
                await asyncio.gather(collector.metadata_finish_task, return_exceptions=True)
            log("Pro recording diagnostics: " + json.dumps({"phase": "recording", "counts": {
                "start_sent": int(collector.start_sent), "start_accepted": int(collector.start_accepted),
                "start_refused": int(collector.start_refused), "stop_sent": int(collector.stop_sent),
                "media_packets": collector.buffer.packets, "complete": int(collector.buffer.complete),
                "oracle_input_packets": min(1000000, oracle.input_packets),
                "oracle_output_frames": min(1000000, oracle.output_frames),
                "oracle_framing_errors": min(1000000, oracle.framing_errors),
                "oracle_pending_frames": oracle.frames.qsize(),
                "oracle_playback_frames": min(1000000, oracle.playback_frames),
                "oracle_playback_rejected": min(1000000, oracle.playback_frames_rejected),
                **{f"oracle_playback_cmd_{key}": min(1000000, count)
                   for key, count in oracle.playback_commands.items()},
                "rtc_non_ptcs_messages": min(1000000, oracle.non_ptcs_messages),
                "oracle_receiver_packets_unsent": min(1000000, oracle.receiver_packets_unsent),
                "oracle_receiver_bytes_unsent": min(100000000, oracle.receiver_packet_bytes_unsent),
                "oracle_receiver_packets_before_last_playback": min(1000000, oracle.receiver_packets_before_last_playback),
                "oracle_input_bytes": min(1000000000, oracle.input_bytes),
                "oracle_output_bytes": min(1000000000, oracle.output_bytes),
                "rtc_non_ptcs_bytes": min(1000000000, oracle.non_ptcs_bytes),
                "oracle_timer_errors": min(1000000, oracle.timer_errors),
                "oracle_timer_tick_confirmed": int(oracle.timer_tick_confirmed),
                **{key: min(1000000, count) for key, count in sorted(oracle.link_commands.items())},
                "session_error": int(collector.error is not None),
                "first_pts_ms": collector.buffer.first_pts if 0 <= (collector.buffer.first_pts or 0) <= 120000 else 0,
                "pts_absolute": int((collector.buffer.first_pts or 0) > 120000),
                "ack_error": collector.ack_error, "frames_consumed": collector.media_packets_seen,
                "distinct_frames": len(collector.buffer.frame_timestamps),
                "expected_frames": collector.buffer.expected_frames or 0,
                "expected_duration_ms": collector.buffer.expected_duration_ms or 0,
                "observed_span_ms": min(1000000, (collector.buffer.last_pts or 0) - (collector.buffer.first_pts or 0)),
                "timestamp_max_gap_ms": min(1000000, collector.buffer.max_timestamp_gap_ms),
                "metadata_count_tolerance": int(collector.buffer.metadata_count_tolerance),
                "end_markers": collector.end_markers, "end_flag": collector.end_flag,
                "end_link": collector.end_link, "end_channel": collector.end_channel,
                "command_open": int(command_open),
                "ice_connected": int(peer.iceConnectionState in {"connected", "completed"}),
                "peer_connected": int(connected),
                "startup_deadline": int(collector.startup_deadline_hit),
                **recording_transport_counts(peer),
                "signalling_authorized": int(signalling_authorized), "relay_granted": int(relay_granted),
                "relay_tcp_preferred": int(prefer_tcp_relay), "offer_received": int(offer_received),
                "answer_sent": int(answer_sent),
                "remote_candidate": remote_candidate, "candidate_rejected": candidate_rejected,
                "remote_hangup": int(remote_hangup),
                "recording_gathered_answer": int(config.get("_recordingGatheredAnswer") is True),
                "recording_dtls12_only": int(_pro_dtls12.get()),
                **recording_remote_counts,
                **({"media_link": profile[0], "media_version": profile[1], "media_sign": profile[3],
                    "media_codec": profile[4], "media_width": profile[5], "media_height": profile[6]}
                   if (profile := next(iter(collector.buffer.profiles), None)) is not None else {})}}))
        if isinstance(collector, ImageCollector):
            log("Pro stored image outcome: " + collector.diagnostic_outcome(started))
        # Fixed local state only: no station IDs, URLs, tokens or SDP in diagnostics.
        phase = collector.phase if collector.phase in {"roster", "initial", "filters", "combined_ai", "event_people", "thumbnails", "snapshot", "images", "recording"} else "unknown"
        peer_state = peer.connectionState if peer.connectionState in {"new", "connecting", "connected", "disconnected", "failed", "closed"} else "unknown"
        log(f"RTC session end: phase={phase}, peer={peer_state}, command_open={int(command_open)}")
        if collector.event_reply_timer is not None:
            collector.event_reply_timer.cancel()
        if "receiver" in locals():
            receiver.cancel()
            await asyncio.gather(receiver, return_exceptions=True)
        if collector.ai_table_timer is not None:
            collector.ai_table_timer.cancel()
        if collector.thumbnail_budget_timer is not None:
            collector.thumbnail_budget_timer.cancel()
        for handle in collector.thumbnail_timeouts.values():
            handle.cancel()
        if heartbeat:
            heartbeat.cancel()
        consumer.cancel()
        await asyncio.gather(consumer, return_exceptions=True)
        await peer.close()
        await oracle.close()
    if collector.error:
        transient_connection_errors = {
            "HomeBase Pro WebRTC connection closed",
            "HomeBase Pro ended the call before its command channel opened",
            "HomeBase Pro signalling connection closed",
        }
        if (isinstance(collector, RecordingCollector) and not collector.start_sent
                and str(collector.error) in transient_connection_errors):
            raise RecordingConnectionUnavailable("Stored-recording connection closed before dispatch") from None
        raise collector.error
    if isinstance(collector, RecordingCollector):
        # The peer and its owned session are already closed before decoding.
        if not collector.buffer.complete:
            raise RuntimeError("Stored recording did not complete")
        deadline = _web_recording_deadline.get()
        if deadline is not None:
            deadline.reschedule(asyncio.get_running_loop().time() + WEB_RECORDING_VALIDATION_SECONDS)
        log("Pro recording validation started")
        await asyncio.to_thread(collector.validate)
        return {"data": collector.result(), "liveStreamsStarted": 0}
    if isinstance(collector, LiveCollector):
        if not collector.first_frame.is_set():
            raise RuntimeError("HomeBase Pro did not deliver live video")
        return {}
    if isinstance(collector, SnapshotCollector):
        return {"data": collector.result(), "liveStreamsStarted": int(collector.start_sent)}
    return {
        "data": collector.result(),
        "liveStreamsStarted": 0,
        "thumbnailResponses": collector.thumbnail_responses,
        "thumbnailMatches": collector.thumbnail_matches,
        "thumbnailDecoded": collector.thumbnail_decoded,
        "thumbnailImages": collector.thumbnail_images,
        "databaseReadMode": collector.event_read_mode,
        "combinedAiStatus": collector.combined_ai_status,
        "eventPersonStatus": collector.ai_table_status,
        "eventPersonRows": collector.ai_table_rows,
        "rosterReturned": collector.roster_received,
    }


def load_native_runner(*, live=False, recording=False, still=False):
    # HA's isolated/safe-path Python may omit the script directory from sys.path.
    # Resolve only this shipped sibling, never a working-directory module.
    import importlib.util
    from pathlib import Path
    path = Path(__file__).resolve().with_name("native_rtc.py")
    spec = importlib.util.spec_from_file_location("baiamonte_native_rtc", path)
    if spec is None or spec.loader is None:
        raise ImportError("Native RTC adapter is unavailable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if still:
        return module.run_native_still
    if recording:
        return module.run_native_recording
    return module.run_native_live if live else module.run_native


async def run_with_native(config: dict[str, Any]) -> dict[str, Any]:
    mode = os.environ.get("BAIAMONTE_PRO_RTC_TRANSPORT", "web")
    if mode not in {"web", "auto", "native"}:
        raise ValueError("Unsupported Pro RTC transport")
    if config.get("mode") == "snapshot" and config.get("nativeStill") is True:
        if not config.get("nativeRtc"):
            raise RuntimeError("Native RTC still route unavailable")
        import sys
        return await load_native_runner(still=True)(config, sys.modules[__name__])
    if config.get("mode") == "live" and config.get("cameraModel") in {"T8417", "T8419", "T8214", "T8222-Z", "T8134", "T8173"}:
        # UDP nominated a relay pair, but the default ClientHello did not
        # complete DTLS. Use the smaller 1.2 handshake on this one live call.
        token = _pro_dtls12.set(True)
        try:
            return await run(config, signalling_mode="scall")
        finally:
            _pro_dtls12.reset(token)
    if config.get("mode") == "live" and config.get("nativeLive") is True:
        if not config.get("nativeRtc"):
            raise RuntimeError("Native RTC live route unavailable")
        import sys
        return await load_native_runner(live=True)(config, sys.modules[__name__])
    if config.get("mode") == "recording":
        if config.get("nativeRecording") is True:
            if not config.get("nativeRtc"):
                raise RuntimeError("Native RTC saved-recording route unavailable")
            import sys
            return await load_native_runner(recording=True)(config, sys.modules[__name__])
        return await run_recording_with_recovery(config)
    if config.get("mode") in {"snapshot", "live"}:
        # T8173 can receive a relay and exchange SDP without opening ICE.
        # Reuse the owned, pre-dispatch-only alternate after session cleanup.
        if config.get("mode") == "snapshot" and config.get("cameraModel") == "T8173":
            config = {**config, "c31OfferRecovery": True}
        if config.get("mode") == "live" or config.get("c31OfferRecovery") is True:
            return await run_c31_snapshot(config, os.environ.get("BAIAMONTE_PRO_SIGNALING_MODE", "scall"))
        return await run(config)
    if mode != "web" and config.get("nativeRtc"):
        import sys
        try:
            run_native = load_native_runner()
            native = run_native(config, sys.modules[__name__])
            if mode == "auto":
                # Reserve most of the shared 50-second budget for working Web
                # fallback, including native worker cleanup before trying it.
                result = await asyncio.wait_for(native, timeout=18)
            else:
                result = await native
            return {**result, "transport": "native", "transportMode": mode, "webFallbackUsed": False}
        except (ImportError, RuntimeError, OSError, ValueError, asyncio.TimeoutError):
            log("Native RTC unavailable; using web control fallback" if mode == "auto" else "Native RTC unavailable")
            if mode == "native":
                raise
    elif mode == "native":
        raise RuntimeError("Native RTC route unavailable for this request")
    result = await run(config)
    return {**result, "transport": "web", "transportMode": mode, "webFallbackUsed": mode == "auto"}


async def run_web_recording(config: dict[str, Any]) -> dict[str, Any]:
    # Both RTC attempts share one deadline; validation reschedules the same
    # scope only after complete media and release of the owned RTC session.
    deadline = asyncio.timeout(WEB_RECORDING_TRANSPORT_SECONDS)
    try:
        async with deadline as scope:
            transport_end = scope.when()
            token = _web_recording_deadline.set(scope)
            try:
                return await run_with_native(config)
            finally:
                _web_recording_deadline.reset(token)
    except TimeoutError:
        if deadline.expired():
            phase = "transport" if deadline.when() == transport_end else "validation"
            log(f"Pro recording deadline expired: {phase}")
        raise


async def main(*, control: bool = False) -> None:
    config = json.loads(sys.stdin.buffer.readline(65536)) if control else json.load(sys.stdin)
    if bool(config.get("nativePtz")) != control:
        raise ValueError("Invalid native live control input")
    # Budget includes discovery, signing and ICE; leave time for peer/SCTP
    # cleanup before the parent's 60-second hard deadline.
    task = asyncio.current_task()
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        budget = 118 if config.get("mode") in {"recording", "live"} else 50
        if config.get("mode") == "live" and config.get("nativePtz") is True:
            budget = 148
        if config.get("mode") == "recording" and config.get("nativeRecording") is not True:
            result = await run_web_recording(config)
        else:
            result = await asyncio.wait_for(run_with_native(config), timeout=budget)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)
    if config.get("mode") != "live":
        json.dump(result, sys.stdout, separators=(",", ":"))
        sys.stdout.write("\n")


def codec_selftest() -> None:
    """Build-time decode/encode test using synthetic, non-camera HEVC frames."""
    import av
    import io
    from pathlib import Path

    decoder = av.CodecContext.create("hevc", "r")
    decoder.thread_count = 1
    raw = (Path(__file__).parent / "fixtures" / "pro-still.hevc").read_bytes()
    frames = []
    for packet in [*decoder.parse(raw), *decoder.parse(b"")]:
        frames.extend(decoder.decode(packet))
    frames.extend(decoder.decode(None))
    if not frames:
        raise RuntimeError("Pro HEVC decoder self-test failed")
    image = encode_live_still(frames[0])
    with av.open(io.BytesIO(image)) as container:
        verified = next(container.decode(video=0))
        if (verified.width, verified.height) != (64, 48):
            raise RuntimeError("Pro JPEG encoder self-test failed")


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--codec-selftest"]:
            codec_selftest()
        elif sys.argv[1:] == ["--native-selftest"]:
            assert load_native_runner().__name__ == "run_native"
        else:
            asyncio.run(main(control=sys.argv[1:] == ["--native-live-control"]))
    except Exception as error:
        log(type(error).__name__)
        raise SystemExit(1) from error
