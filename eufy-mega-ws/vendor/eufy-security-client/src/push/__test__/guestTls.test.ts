import { EventEmitter } from "node:events";
import * as tls from "tls";
import { PushClient } from "../client";

jest.mock("tls", () => ({ connect: jest.fn() }));

function fixture(isolated: boolean) {
  const socket = Object.assign(new EventEmitter(), {
    authorized: false,
    setKeepAlive: jest.fn(),
    write: jest.fn(),
  });
  (tls.connect as jest.Mock).mockReturnValue(socket);
  const client = Object.assign(Object.create(PushClient.prototype), {
    HOST: "mtalk.google.com",
    PORT: 5228,
    isolated,
    pushClientParser: Object.assign(new EventEmitter(), { resetState: jest.fn() }),
    buildLoginRequest: jest.fn().mockReturnValue(Buffer.from([1])),
  }) as PushClient;
  return { client, socket };
}

test("Guest push identifies the server and waits to send login until verified TLS", () => {
  const { client, socket } = fixture(true);
  client.connect();
  expect(tls.connect).toHaveBeenLastCalledWith(5228, "mtalk.google.com", {
    servername: "mtalk.google.com",
    rejectUnauthorized: true,
  });
  socket.emit("connect");
  expect(socket.write).not.toHaveBeenCalled();
  socket.authorized = true;
  socket.emit("secureConnect");
  expect(socket.write).toHaveBeenCalledTimes(1);
});

test("Guest push never sends its login on an unverified socket", () => {
  const { client, socket } = fixture(true);
  client.connect();
  socket.emit("secureConnect");
  expect(socket.write).not.toHaveBeenCalled();
});

test("the existing main push startup keeps its current connection options", () => {
  const { client, socket } = fixture(false);
  client.connect();
  expect(tls.connect).toHaveBeenLastCalledWith(5228, "mtalk.google.com", { rejectUnauthorized: false });
  expect(socket.write).toHaveBeenCalledTimes(1);
});
