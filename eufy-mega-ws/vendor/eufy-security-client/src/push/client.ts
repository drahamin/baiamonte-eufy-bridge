import Long from "long";
import * as path from "path";
import { load, Root } from "protobufjs";
import * as tls from "tls";
import { TypedEmitter } from "tiny-typed-emitter";

import { Message, MessageTag, RawPushMessage } from "./models";
import { PushClientParser } from "./parser";
import { PushClientEvents } from "./interfaces";
import { getError, parseJSON } from "../utils";
import { BuildHeartbeatAckRequestError, BuildHeartbeatPingRequestError, BuildLoginRequestError } from "./error";
import { ensureError } from "../error";
import { getNullTerminatedString } from "../p2p/utils";
import { rootPushLogger } from "../logging";

export class PushClient extends TypedEmitter<PushClientEvents> {
  private readonly HOST = "mtalk.google.com";
  private readonly PORT = 5228;
  private readonly MCS_VERSION = 41;

  private readonly HEARTBEAT_INTERVAL = 5 * 60 * 1000;

  private lastRxAt = 0;
  private heartbeatAwaitingSince?: number;
  private loggedIn = false;
  private streamId = 0;
  private lastStreamIdReported = -1;
  private currentDelay = 0;
  private client?: tls.TLSSocket;
  private heartbeatTimeout?: NodeJS.Timeout;
  private reconnectTimeout?: NodeJS.Timeout;

  private persistentIds: Array<string> = [];

  private static proto: Root | null = null;

  private pushClientParser: PushClientParser;
  private auth: {
    androidId: string;
    securityToken: string;
  };

  private constructor(pushClientParser: PushClientParser, auth: { androidId: string; securityToken: string },
                      private readonly isolated: boolean) {
    super();
    this.pushClientParser = pushClientParser;
    this.auth = auth;
  }

  private get logger() {
    return this.isolated ? undefined : rootPushLogger;
  }

  public static async init(auth: { androidId: string; securityToken: string }, isolated = false): Promise<PushClient> {
    this.proto = await load(path.join(__dirname, "./proto/mcs.proto"));
    const pushClientParser = await PushClientParser.init();
    return new PushClient(pushClientParser, auth, isolated);
  }

  private initialize(): void {
    this.loggedIn = false;
    this.lastRxAt = 0;
    this.heartbeatAwaitingSince = undefined;
    if (this.heartbeatTimeout) clearTimeout(this.heartbeatTimeout);
    this.heartbeatTimeout = undefined;
    this.streamId = 0;
    this.lastStreamIdReported = -1;

    if (this.client) {
      this.client.removeAllListeners();
      this.client.destroy();
      this.client = undefined;
    }
    this.pushClientParser.resetState();

    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = undefined;
    }
  }

  public getPersistentIds(): Array<string> {
    return this.persistentIds;
  }

  public setPersistentIds(ids: Array<string>): void {
    this.persistentIds = ids;
  }

  public connect(): void {
    this.initialize();

    // A reconnect must not accumulate parser callbacks and duplicate detections.
    this.pushClientParser.removeAllListeners("message");
    this.pushClientParser.on("message", (message) => this.handleParsedMessage(message));

    const socket = tls.connect(this.PORT, this.HOST, {
      rejectUnauthorized: this.isolated,
      ...(this.isolated ? { servername: this.HOST } : {}),
    });
    this.client = socket;
    socket.setKeepAlive(true);

    socket.on("connect", () => this.onSocketConnect());
    socket.on("close", () => this.onSocketClose());
    socket.on("error", (error: any) => this.onSocketError(error));
    socket.on("data", (newData: any) => this.onSocketData(newData));

    if (this.isolated) {
      socket.once("secureConnect", () => {
        if (socket.authorized) socket.write(this.buildLoginRequest());
      });
    } else {
      socket.write(this.buildLoginRequest());
    }
  }

  private buildLoginRequest(): Buffer {
    const androidId = this.auth.androidId;
    const securityToken = this.auth.securityToken;

    const LoginRequestType = PushClient.proto!.lookupType("mcs_proto.LoginRequest");
    const hexAndroidId = Long.fromString(androidId).toString(16);
    const loginRequest = {
      adaptiveHeartbeat: false,
      authService: 2,
      authToken: securityToken,
      id: "chrome-63.0.3234.0",
      domain: "mcs.android.com",
      deviceId: `android-${hexAndroidId}`,
      networkType: 1,
      resource: androidId,
      user: androidId,
      useRmq2: true,
      setting: [{ name: "new_vc", value: "1" }],
      clientEvent: [] as any[],
      receivedPersistentId: this.persistentIds,
    };

    const errorMessage = LoginRequestType.verify(loginRequest);
    if (errorMessage) {
      throw new BuildLoginRequestError(errorMessage, { context: { loginRequest: loginRequest } });
    }

    const buffer = LoginRequestType.encodeDelimited(loginRequest).finish();
    return Buffer.concat([Buffer.from([this.MCS_VERSION, MessageTag.LoginRequest]), buffer]);
  }

  private buildHeartbeatPingRequest(stream_id: number | undefined): Buffer {
    const heartbeatPingRequest: Record<string, any> = {};

    if (stream_id) {
      heartbeatPingRequest.last_stream_id_received = stream_id;
    }

    this.logger?.debug(`Push client - heartbeatPingRequest`, {
      streamId: stream_id,
      request: JSON.stringify(heartbeatPingRequest),
    });
    const HeartbeatPingRequestType = PushClient.proto!.lookupType("mcs_proto.HeartbeatPing");
    const errorMessage = HeartbeatPingRequestType.verify(heartbeatPingRequest);
    if (errorMessage) {
      throw new BuildHeartbeatPingRequestError(errorMessage, {
        context: { heartbeatPingRequest: heartbeatPingRequest },
      });
    }

    const buffer = HeartbeatPingRequestType.encodeDelimited(heartbeatPingRequest).finish();
    return Buffer.concat([Buffer.from([MessageTag.HeartbeatPing]), buffer]);
  }

  private buildHeartbeatAckRequest(stream_id?: number, status?: number): Buffer {
    const heartbeatAckRequest: Record<string, any> = {};

    if (stream_id && !status) {
      heartbeatAckRequest.last_stream_id_received = stream_id;
    } else if (!stream_id && status) {
      heartbeatAckRequest.status = status;
    } else {
      heartbeatAckRequest.last_stream_id_received = stream_id;
      heartbeatAckRequest.status = status;
    }
    this.logger?.debug(`Push client - heartbeatAckRequest`, {
      streamId: stream_id,
      status: status,
      request: JSON.stringify(heartbeatAckRequest),
    });

    const HeartbeatAckRequestType = PushClient.proto!.lookupType("mcs_proto.HeartbeatAck");
    const errorMessage = HeartbeatAckRequestType.verify(heartbeatAckRequest);
    if (errorMessage) {
      throw new BuildHeartbeatAckRequestError(errorMessage, { context: { heartbeatAckRequest: heartbeatAckRequest } });
    }

    const buffer = HeartbeatAckRequestType.encodeDelimited(heartbeatAckRequest).finish();
    return Buffer.concat([Buffer.from([MessageTag.HeartbeatAck]), buffer]);
  }

  private onSocketData(newData: Buffer): void {
    this.pushClientParser.handleData(newData);
  }

  private onSocketConnect(): void {
    //
  }

  private onSocketClose(): void {
    this.loggedIn = false;
    if (this.heartbeatTimeout) {
      clearTimeout(this.heartbeatTimeout);
      this.heartbeatTimeout = undefined;
    }

    this.emit("close");
    this.scheduleReconnect();
  }

  private onSocketError(err: any): void {
    const error = ensureError(err);
    this.logger?.error(`Push client - Socket Error`, { error: getError(error) });
  }

  private handleParsedMessage(message: Message): void {
    this.lastRxAt = Date.now();
    this.heartbeatAwaitingSince = undefined;
    this.resetCurrentDelay();
    switch (message.tag) {
      case MessageTag.DataMessageStanza:
        this.logger?.debug(`Push client - DataMessageStanza`, { message: JSON.stringify(message) });
        if (message.object && message.object.persistentId) this.persistentIds.push(message.object.persistentId);

        this.emit("message", this.convertPayloadMessage(message));
        break;
      case MessageTag.HeartbeatPing:
        this.handleHeartbeatPing(message);
        break;
      case MessageTag.HeartbeatAck:
        this.handleHeartbeatAck(message);
        break;
      case MessageTag.Close:
        this.logger?.debug(`Push client - Close: Server requested close`, { message: JSON.stringify(message) });
        break;
      case MessageTag.LoginResponse:
        this.logger?.debug("Push client - Login response: GCM -> logged in -> waiting for push messages...", {
          message: JSON.stringify(message),
        });
        this.loggedIn = true;
        this.persistentIds = [];

        this.emit("connect");

        this.heartbeatTimeout = setTimeout(() => {
          this.scheduleHeartbeat(this);
        }, this.getHeartbeatInterval());
        break;
      case MessageTag.LoginRequest:
        this.logger?.debug(`Push client - Login request`, { message: JSON.stringify(message) });
        break;
      case MessageTag.IqStanza:
        this.logger?.debug(`Push client - IqStanza: Not implemented`, { message: JSON.stringify(message) });
        break;
      default:
        this.logger?.debug(`Push client - Unknown message`, { message: JSON.stringify(message) });
        return;
    }
    this.streamId++;
  }

  private handleHeartbeatPing(message: Message): void {
    this.logger?.debug(`Push client - Heartbeat ping`, { message: JSON.stringify(message) });
    let streamId = undefined;
    let status = undefined;
    if (this.newStreamIdAvailable()) {
      streamId = this.getStreamId();
    }
    if (message.object && message.object.status) {
      status = message.object.status;
    }
    if (this.client) this.client.write(this.buildHeartbeatAckRequest(streamId, status));
  }

  private handleHeartbeatAck(message: Message): void {
    this.logger?.debug(`Push client - Heartbeat acknowledge`, { message: JSON.stringify(message) });
  }

  private convertPayloadMessage(message: Message): RawPushMessage {
    const { appData, ...otherData } = message.object;
    const messageData: Record<string, any> = {};
    appData.forEach((kv: { key: string; value: any }) => {
      if (kv.key === "payload") {
        const payload = parseJSON(getNullTerminatedString(Buffer.from(kv.value, "base64"), "utf8"), this.logger);
        messageData[kv.key] = payload;
      } else {
        messageData[kv.key] = kv.value;
      }
    });

    return {
      ...otherData,
      payload: messageData,
    };
  }

  private getStreamId(): number {
    this.lastStreamIdReported = this.streamId;
    return this.streamId;
  }

  private newStreamIdAvailable(): boolean {
    return this.lastStreamIdReported != this.streamId;
  }

  private scheduleHeartbeat(client: PushClient): void {
    if (client.sendHeartbeat()) {
      this.heartbeatTimeout = setTimeout(() => {
        this.scheduleHeartbeat(client);
      }, client.getHeartbeatInterval());
    } else {
      this.logger?.debug("Push client - Heartbeat disabled!");
    }
  }

  private sendHeartbeat(): boolean {
    let streamId = undefined;
    if (this.newStreamIdAvailable()) {
      streamId = this.getStreamId();
    }

    if (this.client && this.isConnected()) {
      // A quiet camera is normal; an unanswered protocol heartbeat is not.
      if (this.heartbeatAwaitingSince !== undefined &&
          Date.now() - this.heartbeatAwaitingSince >= this.getHeartbeatInterval() &&
          this.lastRxAt <= this.heartbeatAwaitingSince) {
        this.logger?.warn("Push client - Unanswered heartbeat; reconnecting");
        this.loggedIn = false;
        this.client.destroy();
        this.scheduleReconnect();
        return false;
      }
      if (this.heartbeatAwaitingSince === undefined) this.heartbeatAwaitingSince = Date.now();
      this.logger?.debug(`Push client - Sending heartbeat...`, { streamId: streamId });
      this.client.write(this.buildHeartbeatPingRequest(streamId));
      return true;
    } else {
      this.logger?.debug("Push client - No more connected, reconnect...");
      this.scheduleReconnect();
    }
    return false;
  }

  public isConnected(): boolean {
    return this.loggedIn;
  }

  private getHeartbeatInterval(): number {
    return this.HEARTBEAT_INTERVAL;
  }

  private getCurrentDelay(): number {
    const delay = this.currentDelay == 0 ? 5000 : this.currentDelay;

    if (this.currentDelay < 60000) this.currentDelay += 10000;

    if (this.currentDelay >= 60000 && this.currentDelay < 600000) this.currentDelay += 60000;

    return delay;
  }

  private resetCurrentDelay(): void {
    this.currentDelay = 0;
  }

  private scheduleReconnect(): void {
    const delay = this.getCurrentDelay();
    this.logger?.debug("Push client - Schedule reconnect...", { delay: delay });
    if (!this.reconnectTimeout)
      this.reconnectTimeout = setTimeout(() => {
        this.connect();
      }, delay);
  }

  public close(): void {
    const wasConnected = this.isConnected();
    this.initialize();
    if (wasConnected) this.emit("close");
  }
}
