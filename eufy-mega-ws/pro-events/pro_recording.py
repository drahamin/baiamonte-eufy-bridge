"""Bounded Pro record-ID playback, derived from the 6.1.51 app's 6001 request."""
import base64
import json
import math
import struct

MAX_RECORDING_BYTES = 8 * 1024 * 1024


def recording_payload(record_id, *, stop=False):
    if type(record_id) is not int or not 1 <= record_id <= 9007199254740991:
        raise ValueError("Invalid Pro recording identifier")
    # BCRecordListVideoPlayVC: start=0, stop=3, speed=1, event playback=1.
    return {"cmd": 3 if stop else 0, "play_speed": 1, "play_type": 1, "record_id": record_id}


def recording_command(record_id, channel, segment, *, stop=False):
    if type(channel) is not int or not 0 <= channel <= 254:
        raise ValueError("Invalid Pro recording camera channel")
    # Native zx_rtc_send_command's 1700 branch reads commandType; the
    # 1350 account_id/cmd/payload envelope is a different wire protocol.
    body = json.dumps({"commandType": 6001, "data": recording_payload(record_id, stop=stop)},
                      separators=(",", ":")).encode()
    frame = bytearray(16)
    frame[:4] = b"XZYH"
    struct.pack_into("<HI", frame, 4, 1700, len(body))
    frame[10], frame[11] = 1, segment & 255
    # iValue 100 allocates a playback flag into channel and stream fields.
    # Each helper owns one fresh connection; its initial allocation is 10.
    # Stop iValue 103 uses the camera envelope without another allocation.
    frame[12] = channel if stop else 10
    frame[14] = 0 if stop else 10
    return bytes(frame) + body


class RecordingBuffer:
    def __init__(self, *, duration_ms=None, expected_frames=None):
        if duration_ms is not None or expected_frames is not None:
            if (type(duration_ms) is not int or not 1 <= duration_ms <= 120000
                    or type(expected_frames) is not int or not 2 <= expected_frames <= 3600):
                raise ValueError("Invalid retained recording bounds")
        self.expected_duration_ms = duration_ms
        self.expected_frames = expected_frames
        self.video = bytearray()
        self.codec = None
        self.fps = None
        self.width = self.height = 0
        self.packets = 0
        self.packet_sizes = []
        self.channel = None
        self.first_pts = self.last_pts = None
        self.frame_timestamps = set()
        self.max_timestamp_gap_ms = 0
        self.metadata_count_tolerance = False
        self.complete = False
        self.profiles = set()

    def add(self, frame, link):
        if link != 4 or len(frame) < 16 or frame[:4] != b"XZYH":
            return
        command, length = struct.unpack_from("<HI", frame, 4)
        if length != len(frame) - 16 or length > 4 * 1024 * 1024 + 128:
            raise ValueError("Invalid Pro recording frame length")
        # The app's playback thread ends on 1303 with its playback flag in
        # header byte 14. 1304 belongs to the distinct file-download flow.
        if command == 1303:
            if link == 4 and self.channel is not None and frame[14] == 10:
                self.complete = True
            return
        # The app's playback receiver sends both 1300 and 1302 through its
        # video parser. 1302 may carry the initial/key video frame on this link.
        if command not in {1300, 1302}:
            return
        if len(frame) < 38:
            if command == 1302:
                return  # A preview without a video header is not video.
            raise ValueError("Short Pro recording media header")
        body = frame[16:]
        size = struct.unpack_from("<I", body)[0]
        width, height = struct.unpack_from("<HH", body, 10)
        if command == 1302 and (body[5] not in {0, 1} or size != len(body) - 22):
            return
        media = body[22:]
        if command == 1302 and media.startswith((b"\xff\xd8\xff", b"\x89PNG", b"RIFF")):
            return
        profile = (link, frame[10], frame[12], frame[13], body[5], width, height)
        self.profiles.add(profile)
        # Unknown/encrypted layouts must never be mistaken for decoded video.
        if frame[10] not in {0, 1} or frame[13] != 0:
            raise ValueError("Unsupported Pro recording media encoding")
        if body[5] not in {0, 1} or size != len(body) - 22 or not size:
            raise ValueError("Unsupported Pro recording media layout")
        if command == 1302 and not media.startswith((b"\0\0\1", b"\0\0\0\1")):
            raise ValueError("Unsupported initial Pro video layout")
        if not 0 < width <= 4096 or not 0 < height <= 4096 or width * height > 4096 * 2160:
            raise ValueError("Pro recording dimensions exceed limit")
        codec = "h264" if body[5] == 0 else "hevc"
        if self.channel is not None and self.channel != frame[12]:
            raise ValueError("Interleaved Pro recording channels")
        if self.codec is not None and self.codec != codec:
            raise ValueError("Pro recording codec changed")
        if len(self.video) + size > MAX_RECORDING_BYTES or self.packets >= 3600:
            raise ValueError("Pro recording exceeds bounded transfer budget")
        frame_fps = struct.unpack_from("<H", body, 8)[0]
        if self.fps is None and 1 <= frame_fps <= 60:
            self.fps = frame_fps
        pts = struct.unpack_from("<Q", body, 14)[0]
        if self.last_pts is not None and pts < self.last_pts:
            raise ValueError("Pro recording timestamps moved backwards")
        if self.last_pts is not None:
            self.max_timestamp_gap_ms = max(self.max_timestamp_gap_ms, pts - self.last_pts)
        self.first_pts = pts if self.first_pts is None else self.first_pts
        self.last_pts = pts
        self.frame_timestamps.add(pts)
        self.channel, self.codec, self.width, self.height = frame[12], codec, width, height
        self.packet_sizes.append(size)
        self.video.extend(body[22:])
        self.packets += 1

    def _normal_metadata_count(self):
        return max(2, self.expected_frames - 2, math.ceil(self.expected_frames * 0.99))

    def metadata_complete(self):
        if self.expected_frames is None or self.first_pts is None or self.last_pts is None:
            return False
        frames = len(self.frame_timestamps)
        span = self.last_pts - self.first_pts
        if not max(1, (frames - 1) * 1000 / 60) <= span <= self.expected_duration_ms + 1000:
            return False
        if frames >= self._normal_metadata_count():
            return True
        # Some finalized rows count one or two more frames than the app exports.
        # The official clip can have variable frame spacing, including pauses
        # longer than one nominal period. Bound the largest pause separately
        # from total duration, and require a complete decode.
        frame_period = self.expected_duration_ms / self.expected_frames
        return (
            frames >= max(2, self.expected_frames - 2, math.ceil(self.expected_frames * 0.98))
            and abs(self.expected_duration_ms - span) <= math.ceil(frame_period)
            and self.max_timestamp_gap_ms <= math.ceil(frame_period * 4)
        )

    def mark_metadata_complete(self):
        if not self.metadata_complete():
            raise ValueError("Stored recording did not reach its retained bounds")
        self.metadata_count_tolerance = len(self.frame_timestamps) < self._normal_metadata_count()
        self.complete = True

    def result(self, record_id, camera_channel):
        if not self.complete or self.packets < 2 or not self.video:
            raise RuntimeError("HomeBase Pro did not finish the stored recording")
        duration = (self.last_pts - self.first_pts) / 1000
        if not 0 < duration <= 120:
            raise ValueError("Invalid Pro recording duration")
        return {"recording": {"data": base64.b64encode(self.video).decode(),
                "recordId": record_id, "cameraChannel": camera_channel,
                "codec": self.codec, "width": self.width, "height": self.height,
                "packets": self.packets, "durationSeconds": duration,
                "fps": self.fps or max(1, min(60, round((len(self.frame_timestamps) - 1) / duration)))}}


class RecordingDecodeError(ValueError):
    def __init__(self, code, decoded):
        super().__init__("Stored recording did not pass full decode validation")
        self.code, self.decoded = code, decoded


def nal_counts(video, codec):
    import re
    types = []
    for match in re.finditer(b"\\x00\\x00(?:\\x00)?\\x01(.)", video, re.DOTALL):
        byte = match.group(1)[0]
        types.append((byte >> 1) & 63 if codec == "hevc" else byte & 31)
    return {"nal_vps": types.count(32) if codec == "hevc" else 0,
            "nal_sps": types.count(33 if codec == "hevc" else 7),
            "nal_pps": types.count(34 if codec == "hevc" else 8),
            "nal_keyframes": sum(t in ({16,17,18,19,20,21} if codec == "hevc" else {5}) for t in types)}


def validate_recording(video, codec, packets, expected_frames=None, *, packet_sizes=None):
    """Decode every original app frame, including delayed decoder output."""
    import io
    import time
    import av
    deadline = time.monotonic() + 60
    decoded = 0
    stage = 1
    def count(frame):
        nonlocal decoded
        if decoded >= 3600 or frame.width <= 0 or frame.height <= 0 or frame.width * frame.height > 4096 * 2160:
            raise RecordingDecodeError(4, decoded)
        if time.monotonic() > deadline:
            raise RecordingDecodeError(6, decoded)
        decoded += 1
    try:
        if packet_sizes is not None:
            if (not packet_sizes or len(packet_sizes) > 3600 or sum(packet_sizes) != len(video)
                    or any(type(size) is not int or size <= 0 for size in packet_sizes)):
                raise RecordingDecodeError(5, decoded)
            decoder = av.CodecContext.create(codec, "r")
            decoder.thread_count = 2
            decoder.thread_type = "AUTO"
            offset = 0
            stage = 2
            for size in packet_sizes:
                if time.monotonic() > deadline:
                    raise RecordingDecodeError(6, decoded)
                for frame in decoder.decode(av.Packet(bytes(video[offset:offset + size]))):
                    count(frame)
                offset += size
            for frame in decoder.decode(None):
                count(frame)
        else:
            with av.open(io.BytesIO(video), format=codec) as container:
                decoder = container.streams.video[0].codec_context
                decoder.thread_count = 2
                decoder.thread_type = "AUTO"
                stage = 2
                for frame in container.decode(video=0):
                    count(frame)
        if decoded < max(2, packets - 2, (expected_frames or 0) - 2):
            raise RecordingDecodeError(3, decoded)
    except RecordingDecodeError:
        raise
    except Exception:
        raise RecordingDecodeError(stage, decoded) from None
    return decoded
