import { Camera, Device } from "../device";
import { HTTPApi } from "../api";
import { DeviceListResponse } from "../models";
import { DeviceType, DeviceProperties, PropertyName } from "../types";
import { rootHTTPLogger } from "../../logging";

const camera = (type = 999999, model = "SYNTHETIC") => Camera.getInstance(
  {} as HTTPApi,
  { device_type: type, device_model: model, device_sn: "synthetic-camera", station_sn: "synthetic-own-station" } as DeviceListResponse,
  {},
);

describe("Camera-owned transient states", () => {
  it("supplies missing read-only event metadata without declaring hardware controls", async () => {
    const cam = await camera();
    for (const name of [PropertyName.DeviceMotionDetected, PropertyName.DevicePersonDetected, PropertyName.DevicePersonName]) {
      expect(cam.getPropertyMetadata(name)).toEqual(expect.objectContaining({ name, readable: true, writeable: false }));
    }
    expect(cam.getPropertiesMetadata()[PropertyName.DeviceMotionDetection]).toBeUndefined();
    expect(() => cam.getPropertyMetadata("unverifiedHardwareControl")).toThrow();
    const other = Object.create(Device.prototype) as Device;
    Object.assign(other, { rawDevice: cam.getRawDevice(), properties: {} });
    expect(other.getPropertiesMetadata()[PropertyName.DevicePersonName]).toBeUndefined();
  });
  it("delivers actual motion/person callbacks for generic camera catalogs", async () => {
    const cam = await camera();
    const motion = jest.fn(), person = jest.fn();
    cam.on("motion detected", motion);cam.on("person detected", person);
    const errors = jest.spyOn(rootHTTPLogger, "error").mockImplementation(() => undefined);
    try {
      cam.updateProperty(PropertyName.DevicePersonName, "Synthetic Person");
      cam.updateProperty(PropertyName.DevicePersonDetected, true);
      cam.updateProperty(PropertyName.DeviceMotionDetected, true);
      expect(person).toHaveBeenCalledWith(cam, true, "Synthetic Person");
      expect(motion).toHaveBeenCalledWith(cam, true);
      expect(errors).not.toHaveBeenCalled();
      cam.updateProperty("unverifiedHardwareControl", 1);
      expect(errors).toHaveBeenCalledTimes(1);
    } finally { errors.mockRestore(); }
  });
  it("preserves existing model-specific metadata", async () => {
    const cam = await camera(DeviceType.CAMERA2, "T8114");
    for (const name of [PropertyName.DeviceMotionDetected, PropertyName.DevicePersonDetected, PropertyName.DevicePersonName, PropertyName.DeviceBattery]) {
      expect(cam.getPropertyMetadata(name)).toEqual(DeviceProperties[DeviceType.CAMERA2][name]);
    }
  });
});
