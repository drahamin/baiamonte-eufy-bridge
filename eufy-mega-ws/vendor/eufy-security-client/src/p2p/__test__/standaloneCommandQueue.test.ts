import { P2PClientProtocol } from "../session";
import { CommandType, ErrorCode } from "../types";

const now = 7_000_000;
const maxAge = 120_000;
const queued = (commandType: CommandType, age: number, nestedCommandType?: CommandType) => ({
  p2pCommand: { commandType, channel: 0 },
  nestedCommandType,
  timestamp: now - age,
});

function session(station = "T8423TEST", guest = false) {
  const p = Object.create(P2PClientProtocol.prototype);
  Object.assign(p, {
    rawStation: { station_sn: station },
    guestCatalogConnection: guest ? {} : undefined,
    connected: true, MAX_COMMAND_QUEUE_TIMEOUT: maxAge,
    sendQueue: [], messageStates: new Map(),
    emit: jest.fn(), _sendCommand: jest.fn(), closeEnergySavingDevice: jest.fn(),
  });
  return p;
}

describe("standalone T8423 command queue", () => {
  beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(now); });
  afterEach(() => jest.useRealTimers());

  it("retires the expired backlog and sends the current camera start in the same pump", () => {
    const p = session();
    const oldStart = queued(CommandType.CMD_DOORBELL_SET_PAYLOAD, 6_000_000, 1000 as CommandType);
    const oldDb = queued(CommandType.CMD_SET_PAYLOAD, 5_950_000, CommandType.CMD_DATABASE);
    const silentPing = queued(CommandType.CMD_PING, maxAge + 1);
    const current = queued(CommandType.CMD_DOORBELL_SET_PAYLOAD, 0, 1000 as CommandType);
    const next = queued(CommandType.CMD_STOP_REALTIME_MEDIA, 0);
    p.sendQueue = [oldStart, oldDb, silentPing, current, next];
    p.sendQueuedMessage();
    expect(p._sendCommand.mock.calls).toEqual([[current]]);
    expect(p.emit.mock.calls.map(([, result]) => [result.command_type, result.return_code])).toEqual([
      [1000, ErrorCode.ERROR_CONNECT_TIMEOUT], [CommandType.CMD_DATABASE, ErrorCode.ERROR_CONNECT_TIMEOUT],
    ]);
    expect(p.sendQueue).toEqual([next]);
  });

  it("doesn't send a new start ahead of an unacknowledged command", () => {
    const p = session();
    const old = queued(CommandType.CMD_STOP_REALTIME_MEDIA, maxAge + 1);
    const current = queued(CommandType.CMD_DOORBELL_SET_PAYLOAD, 0);
    p.sendQueue = [old, current];
    p.messageStates.set(1, { commandType: CommandType.CMD_STOP_REALTIME_MEDIA, acknowledged: false });
    p.sendQueuedMessage();
    expect(p._sendCommand).not.toHaveBeenCalled();
    expect(p.sendQueue).toEqual([old, current]);
  });

  it.each([["T9000TEST", false], ["T8423TEST", true]])(
    "leaves non-target station and Guest queue behavior unchanged (%s, %s)",
    (station, guest) => {
      const p = session(station as string, guest as boolean);
      const old = queued(CommandType.CMD_STOP_REALTIME_MEDIA, maxAge + 1);
      const current = queued(CommandType.CMD_DOORBELL_SET_PAYLOAD, 0);
      p.sendQueue = [old, current];
      p.sendQueuedMessage();
      expect(p._sendCommand.mock.calls).toEqual([[old]]);
      expect(p.sendQueue).toEqual([current]);
    },
  );
});
