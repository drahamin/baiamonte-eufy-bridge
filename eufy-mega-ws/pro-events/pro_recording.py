"""Bounded Pro record-ID playback, derived from the 6.1.51 app's 6001 request."""
import base64
import json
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
    def __init__(self):
        self.video = bytearray()
        self.codec = None
        self.fps = None
        self.width = self.height = 0
        self.packets = 0
        self.channel = None
        self.first_pts = self.last_pts = None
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
            raise ValueError("Short Pro recording media header")
        body = frame[16:]
        size = struct.unpack_from("<I", body)[0]
        width, height = struct.unpack_from("<HH", body, 10)
        profile = (link, frame[10], frame[12], frame[13], body[5], width, height)
        self.profiles.add(profile)
        # Unknown/encrypted layouts must never be mistaken for decoded video.
        if frame[10] not in {0, 1} or frame[13] != 0:
            raise ValueError("Unsupported Pro recording media encoding")
        if body[5] not in {0, 1} or size != len(body) - 22 or not size:
            raise ValueError("Unsupported Pro recording media layout")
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
        self.first_pts = pts if self.first_pts is None else self.first_pts
        self.last_pts = pts
        self.channel, self.codec, self.width, self.height = frame[12], codec, width, height
        self.video.extend(body[22:])
        self.packets += 1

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
                "fps": self.fps or max(1, min(60, round((self.packets - 1) / duration)))}}
