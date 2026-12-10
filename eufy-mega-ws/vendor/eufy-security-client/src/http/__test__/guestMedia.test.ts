import { readGuestCover } from "../guestMedia";

describe("read-only Guest cover", () => {
  afterEach(() => jest.restoreAllMocks());

  it("reads signed HTTPS images without passing the primary account or following redirects", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC0sAAAAASUVORK5CYII=", "base64");
    const get = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(png));
    const url = "https://images.eufy.com/event.png?opaque=synthetic";
    expect(await readGuestCover(url, 4096)).toMatchObject({ data: png, type: { mime: "image/png" } });
    expect(get).toHaveBeenCalledWith(url, { redirect: "error", signal: expect.any(AbortSignal) });
  });

  it("rejects untrusted origins, oversized bodies, and non-image replies", async () => {
    const get = jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("over limit"))
      .mockResolvedValueOnce(new Response("<html>denied</html>"));
    await expect(readGuestCover("http://127.0.0.1/image", 64)).rejects.toThrow("Invalid Guest still URL");
    expect(get).not.toHaveBeenCalled();
    await expect(readGuestCover("https://images.eufy.com/event", 4)).rejects.toThrow("byte limit");
    await expect(readGuestCover("https://images.eufy.com/event", 64)).rejects.toThrow("supported image");
  });
});
