"""App-native control evidence path; own worker, shared deadline, web fallback."""
import asyncio
import base64
import json
import os
import struct
import sys
from pathlib import Path
from datetime import datetime, timezone

class NativeOracle:
    def __init__(self, config):
        self.config = config
        self.process = None
        self.frames = asyncio.Queue(maxsize=8)
        self.ready = asyncio.Event()
        self.failure = asyncio.Event()
        self.failure_phase = "connection"
        self.tasks = []
        self.motion = asyncio.Queue(maxsize=1)
        self.diagnostics = {"phase":"inputs", "counts":{}}
    async def start(self):
        self.process = await asyncio.create_subprocess_exec(os.environ.get("NODE", "node"), str(Path(__file__).with_name("native_rtc_worker.mjs")), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=24*1024*1024)
        self.tasks.append(asyncio.create_task(self.read()))
        self.write({"operation":"initialize", "config":self.config})
        waiting = [asyncio.create_task(self.ready.wait()), asyncio.create_task(self.failure.wait())]
        try:
            timeout = 23 if self.config.get("mode") == "live" else 10
            if self.config.get("mode") == "recording" or os.environ.get("BAIAMONTE_PRO_RTC_TRANSPORT") == "native":
                timeout = 30
            await asyncio.wait(waiting, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
            if not self.ready.is_set() or self.failure.is_set():
                raise RuntimeError(f"Native RTC control connection unavailable ({self.failure_phase})")
        finally:
            for task in waiting: task.cancel()
            await asyncio.gather(*waiting, return_exceptions=True)
    async def read(self):
        try:
            async for line in self.process.stdout:
                m=json.loads(line)
                if m.get("event")=="diagnostics":
                    phase=m.get("phase")
                    allowed={"datagram","kcp_input","kcp_rejected","link_message","link_rejected","bare_wrtc","wrapped_wrtc","frame","ack","notify","auth_rejected","frame_magic_rejected","zstd_frame","ice_peer_rejected","compressed_rejected","call_answered","ice_connected","ack_success","query_ack_rejected","roster_ack_rejected","image_ack_rejected","table_reply","image_reply","wrapped_notify","other_notify","candidate_rejected","remote_candidate","ice_datagram","ice_auth_rejected","ice_request","ice_response","turn_dns_failed","turn_failed","turn_allocated","local_host","local_srflx","local_relay","trying","turn_offered","candidate_signalled","table_forwarded","ice_role_conflict","ice_role_changed","ice_error","ice_response_mismatch","peer_controlling","peer_controlled","ice_buffer_ready","ice_buffer_short","native_live_start","native_live_video"}
                    allowed.update({"recording_peer_ready", "recording_link4", "recording_other_link",
                                    "recording_media_notify", "recording_frames_forwardable",
                                    "recording_other_type2", "recording_other_type7", "recording_other_type62_63",
                                    "recording_other_unknown", "recording_other_playback_header", "recording_other_large"})
                    allowed.update({"ice_selected_direct", "ice_selected_relay",
                                    "turn_permission_ready", "turn_permission_failed",
                                    "pm_start_reply", "pm_start_other_reply", "pm_start_accepted", "pm_start_rejected", "pm_start_zero_video_grace", "pm_video_rtp",
                                    "pm_result_magnitude", "pm_result_negative", "pm_player_admin_matches_station",
                                    "pm_player_admin_differs_from_station", "pm_player_admin_empty",
                                    "pm_video_channel_rejected", "pm_video_auth_rejected"})
                    allowed.update({"ptz_control_opened", "ptz_control_answered", "ptz_control_ready",
                                    "ptz_control_closed", "ptz_control_no_peer", "ptz_control_no_ice",
                                    "ptz_command_sent", "ptz_command_unanswered", "ptz_command_channel_closed",
                                    "ptz_reply_accepted", "ptz_reply_short", "ptz_reply_rejected"})
                    self.diagnostics={"phase":phase if phase in {"inputs","login","ice","connected"} else "unknown", "counts":{k:v for k,v in (m.get("counts") or {}).items() if k in allowed and type(v) is int and 0<=v<=1000000}}
                elif m.get("event")=="ready": self.ready.set()
                elif m.get("event")=="failure":
                    phase=m.get("phase")
                    self.failure_phase=phase if phase in {"inputs","login","ice","closed","command"} else "connection"
                    self.failure.set()
                elif m.get("event") == "ptz" and self.config.get("nativePtz") is True:
                    status = m.get("status")
                    if status in {"accepted", "busy", "unconfirmed"} and not self.motion.full():
                        self.motion.put_nowait(status)
                elif m.get("event") == "video" and self.config.get("mode") == "live":
                    codec = m.get("codec")
                    if codec not in {"h264", "h265"}:
                        raise ValueError("Unknown native video codec")
                    frame = base64.b64decode(m["data"], validate=True)
                    if not frame or len(frame) > 4 * 1024 * 1024:
                        raise ValueError("Invalid native video unit")
                    await self.frames.put((codec, frame))
                elif m.get("event")=="frame":
                    frame=base64.b64decode(m["data"], validate=True)
                    if len(frame)>16*1024*1024: raise ValueError("Native frame too large")
                    await self.frames.put((int(m.get("link",0)),frame))
        except (ValueError,KeyError):
            pass
        finally: self.failure.set()
    def write(self, message):
        if not self.process or self.process.returncode is not None: raise RuntimeError("Native worker unavailable")
        self.process.stdin.write((json.dumps(message)+"\n").encode())
    def send(self, frame): self.write({"operation":"send", "data":base64.b64encode(frame).decode()})
    async def close(self):
        if self.process and self.process.returncode is None:
            try:
                self.write({"operation":"close"})
                await asyncio.wait_for(self.process.wait(), 1)
            except (asyncio.TimeoutError, BrokenPipeError, ConnectionError):
                self.process.terminate()
                try: await asyncio.wait_for(self.process.wait(),2)
                except asyncio.TimeoutError:
                    self.process.kill()
                    await self.process.wait()
        for task in self.tasks: task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

async def run_native(config, helper):
    config={**config, "_nativeCombinedFirst":True}
    oracle=NativeOracle(config)
    collector=(helper.ImageCollector(config,oracle) if config.get("mode")=="image" else helper.EventCollector(config,oracle))
    tasks=[]
    local_counts={}
    def count(name): local_counts[name]=min(1000000,local_counts.get(name,0)+1)
    try:
        await oracle.start()
        helper.log("Native RTC control connected")
        collector.send_initial()
        async def skip_roster():
            await asyncio.sleep(helper.ROSTER_RESPONSE_SECONDS)
            collector.skip_optional_roster()
        tasks.append(asyncio.create_task(skip_roster()))
        async def consume():
            while not collector.done.is_set():
                _,frame=await oracle.frames.get()
                if len(frame)<16 or frame[:4]!=b"XZYH": continue
                count("frames_consumed")
                cmd=struct.unpack_from("<H",frame,4)[0]
                payload=frame[16:]
                if cmd==1350 and len(payload)>=4 and struct.unpack_from("<i",payload)[0]<0:
                    collector.error=RuntimeError("Native RTC query rejected")
                    collector.done.set()
                elif cmd==1306:
                    try:
                        value=json.loads(payload.split(b"\0",1)[0])
                        if isinstance(value,dict):
                            count("table_json")
                            transaction=str(value.get("transaction", ""))
                            count("transaction_matched" if transaction and transaction in {collector.pending_transaction,collector.roster_transaction} else "transaction_missing" if not transaction else "transaction_unmatched")
                            if value.get("cmd") in {10000,10011,10066}: count("reply_"+str(value["cmd"]))
                            collector.add_response(value)
                    except (ValueError,TypeError):
                        collector.error=RuntimeError("Native RTC evidence invalid")
                        collector.done.set()
                elif cmd==1308: collector.add_thumbnail(payload)
        tasks.append(asyncio.create_task(consume()))
        done=asyncio.create_task(collector.done.wait()); failure=asyncio.create_task(oracle.failure.wait()); tasks.extend([done,failure])
        await asyncio.wait([done,failure],timeout=32,return_when=asyncio.FIRST_COMPLETED)
        if collector.error:
            helper.log("Native RTC query outcome: "+("rejected" if str(collector.error)=="Native RTC query rejected" else "invalid_json"))
            raise collector.error
        if not collector.done.is_set(): raise RuntimeError("Native RTC evidence unavailable")
        return {"data":collector.result(),"liveStreamsStarted":0,"transport":"native", "thumbnailResponses":collector.thumbnail_responses,"thumbnailMatches":collector.thumbnail_matches,"thumbnailDecoded":collector.thumbnail_decoded,"thumbnailImages":collector.thumbnail_images,"databaseReadMode":("combined_ai" if collector.event_read_mode=="aic" else collector.event_read_mode),"combinedAiStatus":collector.combined_ai_status,"eventPersonStatus":collector.ai_table_status,"eventPersonRows":collector.ai_table_rows,"rosterReturned":collector.roster_received}
    finally:
        for task in tasks: task.cancel()
        await asyncio.gather(*tasks,return_exceptions=True)
        for name in ("event_reply_timer","ai_table_timer","thumbnail_budget_timer"):
            handle=getattr(collector,name,None)
            if handle: handle.cancel()
        for handle in collector.thumbnail_timeouts.values(): handle.cancel()
        await oracle.close()
        oracle.diagnostics["counts"].update(local_counts)
        helper.log("Native RTC diagnostics: "+json.dumps(oracle.diagnostics, separators=(",",":")))


class NativeVideoOutput:
    """Publish Annex B only after one real frame has supplied valid dimensions."""
    def __init__(self):
        self.codec = None
        self.decoder = None
        self.pending = bytearray()
        self.started = False
        self.units_seen = 0
        self.decode_errors = 0

    def write(self, codec, data):
        import av

        if self.started:
            if codec != self.codec:
                raise ValueError("Native live video changed codec")
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
            return
        if codec != self.codec:
            self.pending.clear()
            self.codec = codec
            self.decoder = av.CodecContext.create("hevc" if codec == "h265" else "h264", "r")
            self.decoder.thread_count = 1
        self.units_seen += 1
        self.pending.extend(data)
        if len(self.pending) > 4 * 1024 * 1024:
            raise RuntimeError("Native live video exceeded its first-frame budget")
        try:
            frames = self.decoder.decode(av.Packet(data))
        except av.FFmpegError:
            self.decode_errors += 1
            return
        if not frames:
            return
        frame = frames[0]
        if not 16 <= frame.width <= 4096 or not 16 <= frame.height <= 4096 or frame.width * frame.height > 4096 * 2160:
            raise ValueError("Invalid native video dimensions")
        sys.stdout.buffer.write(struct.pack("<4sBHH", b"PRLV", int(codec == "h265"), frame.width, frame.height))
        sys.stdout.buffer.write(self.pending)
        sys.stdout.buffer.flush()
        self.pending.clear()
        self.started = True


async def relay_c31_motion(oracle, video, helper):
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=128)
    transport, _ = await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
    try:
        async for line in reader:
            if len(line) != 2 or line[0] not in b"1234" or not video.started:
                helper.log("C31 PTZ result: unconfirmed")
                continue
            oracle.write({"operation": "ptz", "direction": int(line[:1])})
            try:
                status = await asyncio.wait_for(oracle.motion.get(), 30)
            except asyncio.TimeoutError:
                helper.log("C31 PTZ result: unconfirmed")
                return  # No further requests after an ambiguous reply.
            helper.log(f"C31 PTZ result: {status}")
            if status != "accepted":
                return
    finally:
        transport.close()


async def run_native_live(config, helper):
    oracle = NativeOracle(config)
    video = NativeVideoOutput()
    motion = None
    failure = asyncio.create_task(oracle.failure.wait())

    async def read_video(timeout):
        frame = asyncio.create_task(oracle.frames.get())
        try:
            done, _ = await asyncio.wait(
                (frame, failure), timeout=timeout, return_when=asyncio.FIRST_COMPLETED
            )
            return frame.result() if frame in done else None
        finally:
            if not frame.done():
                frame.cancel()
                await asyncio.gather(frame, return_exceptions=True)

    try:
        async with asyncio.timeout(33):
            await oracle.start()
            while not video.started:
                frame = await read_video(12)
                if frame is None:
                    raise RuntimeError("Native RTC delivered no decodable live frame")
                video.write(*frame)
        if config.get("nativePtz") is True:
            motion = asyncio.create_task(relay_c31_motion(oracle, video, helper))
        # Allow a steering step, visual settlement and a checked return on
        # the same PM view. The ordinary native preview keeps its shorter limit.
        stream_timeout = 105 if config.get("nativePtz") is True else 55
        async with asyncio.timeout(stream_timeout):
            while True:
                frame = await read_video(5)
                if frame is None:
                    break
                video.write(*frame)
    except asyncio.TimeoutError:
        if not video.started:
            raise RuntimeError("Native RTC delivered no decodable live frame") from None
    finally:
        failure.cancel()
        await asyncio.gather(failure, return_exceptions=True)
        if motion is not None:
            motion.cancel()
            await asyncio.gather(motion, return_exceptions=True)
        await oracle.close()
        oracle.diagnostics["counts"].update(
            live_units_to_decoder=video.units_seen,
            live_decode_errors=video.decode_errors,
            live_decoded=int(video.started),
        )
        helper.log("Native RTC diagnostics: " + json.dumps(oracle.diagnostics, separators=(",", ":")))
    return {}


async def run_native_still(config, helper):
    """Decode one native frame and retire its owned call before returning it."""
    import av

    oracle = NativeOracle({**config, "mode": "live", "nativePtz": False})
    closed = asyncio.create_task(oracle.failure.wait())
    codec = None
    decoder = None
    received = 0
    try:
        async with asyncio.timeout(33):
            await oracle.start()
            while not oracle.failure.is_set():
                pending = asyncio.create_task(oracle.frames.get())
                try:
                    done, _ = await asyncio.wait((pending, closed), return_when=asyncio.FIRST_COMPLETED)
                    if pending not in done:
                        break
                    name, unit = pending.result()
                finally:
                    if not pending.done():
                        pending.cancel()
                        await asyncio.gather(pending, return_exceptions=True)
                received += len(unit)
                if received > 8 * 1024 * 1024:
                    raise RuntimeError("Native still exceeded its media budget")
                if name != codec:
                    codec = name
                    decoder = av.CodecContext.create("hevc" if codec == "h265" else "h264", "r")
                    decoder.thread_count = 1
                try:
                    frames = decoder.decode(av.Packet(unit))
                except av.FFmpegError:
                    continue
                for frame in frames:
                    if frame.width < 960 or frame.height < 540:
                        continue
                    captured = datetime.now(timezone.utc).isoformat()
                    jpeg = helper.encode_live_still(frame)
                    return {"data": {"snapshot": {
                        "data": base64.b64encode(jpeg).decode("ascii"),
                        "mimeType": "image/jpeg", "capturedAt": captured,
                    }}}
        raise RuntimeError("Native RTC still returned no higher-resolution frame")
    finally:
        closed.cancel()
        await asyncio.gather(closed, return_exceptions=True)
        await oracle.close()
        helper.log("Native RTC still diagnostics: " + json.dumps(oracle.diagnostics, separators=(",", ":")))


async def run_native_recording(config, helper):
    """Read one exact saved recording through the station control/playback link."""
    oracle = NativeOracle(config)
    collector = helper.RecordingCollector(config, oracle)
    tasks = []

    async def consume():
        while not collector.done.is_set():
            link, frame = await oracle.frames.get()
            if link == 0:
                collector.add_ack(frame, link)
            elif link == 4:
                await collector.add_media(frame, link)

    try:
        await oracle.start()
        collector.send_initial()
        tasks = [asyncio.create_task(consume()), asyncio.create_task(collector.done.wait()),
                 asyncio.create_task(oracle.failure.wait())]
        done, _ = await asyncio.wait(tasks, timeout=95, return_when=asyncio.FIRST_COMPLETED)
        if tasks[0] in done:
            tasks[0].result()
        if collector.error:
            raise collector.error
        if not collector.buffer.complete:
            raise RuntimeError("Native RTC saved recording did not complete")
    finally:
        if collector.metadata_finish_task:
            collector.metadata_finish_task.cancel()
            await asyncio.gather(collector.metadata_finish_task, return_exceptions=True)
        try:
            collector.stop()
            if collector.stop_sent:
                await asyncio.sleep(0.15)
        except (BrokenPipeError, ConnectionError, RuntimeError):
            pass
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await oracle.close()
        counts = oracle.diagnostics["counts"]
        counts.update(start_sent=int(collector.start_sent), start_accepted=int(collector.start_accepted),
                      ack_error=collector.ack_error, media_packets=collector.buffer.packets,
                      complete=int(collector.buffer.complete),
                      expected_frames=collector.buffer.expected_frames or 0)
        helper.log("Pro recording diagnostics: " + json.dumps(oracle.diagnostics, separators=(",", ":")))
    await asyncio.to_thread(collector.validate)
    return {"data": collector.result(), "liveStreamsStarted": 0, "transport": "native"}
