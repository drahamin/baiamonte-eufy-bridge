/** App 6.1.40 bundle audit, mega-yfue/eufy-sdk#685: these S120 writes send the wrong value. */
export const controlWriteSupported = (model: string, name: string): boolean =>
  !(String(model ?? "").startsWith("T81A0") && ["speakerVolume", "lightSettingsBrightnessManual"].includes(name));
