import { EufySecurity } from "eufy-security-client";
import { parse } from "date-and-time";

import { UnknownCommandError } from "../error.js";
import { Client } from "../server.js";
import { StationCommand } from "./command.js";
import {
  IncomingCommandSetProperty,
  IncomingCommandTriggerAlarm,
  IncomingCommandSetGuardMode,
  IncomingMessageStation,
  IncomingCommandHasCommand,
  IncomingCommandHasProperty,
  IncomingCommandChime,
  IncomingCommandDownloadImage,
  IncomingCommandCaptureLiveSnapshot,
  IncomingCommandDatabaseQueryLocal,
  IncomingCommandDatabaseQueryByDate,
  IncomingCommandDatabaseCountByDate,
  IncomingCommandDatabaseDelete,
  IncomingCommandDatabaseQueryAicEvents,
} from "./incoming_message.js";
import { StationResultTypes } from "./outgoing_message.js";
import {
  dumpStationProperties,
  dumpStationPropertiesMetadata,
} from "./properties.js";

export class StationMessageHandler {
  static async handle(
    message: IncomingMessageStation,
    driver: EufySecurity,
    client: Client,
  ): Promise<StationResultTypes[StationCommand]> {
    const { serialNumber, command } = message;

    const station = await driver.getStation(serialNumber);
    switch (command) {
      case StationCommand.captureLiveSnapshot: {
        if (client.schemaVersion < 21) throw new UnknownCommandError(command);
        const device = await driver.getDevice(
          (message as IncomingCommandCaptureLiveSnapshot).deviceSN,
        );
        if (device.getStationSerial() !== station.getSerial()) {
          throw new Error("Snapshot camera is not attached to this station");
        }
        return station.captureLiveSnapshot(device);
      }
      case StationCommand.reboot:
        station.rebootHUB();
        return client.schemaVersion >= 13 ? { async: true } : {};
      case StationCommand.setGuardMode:
        if (client.schemaVersion <= 12) {
          station.setGuardMode((message as IncomingCommandSetGuardMode).mode);
          return {};
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.isConnected: {
        const result = station.isConnected();

        if (client.schemaVersion <= 3) {
          return { connected: result };
        } else if (client.schemaVersion >= 4) {
          return {
            serialNumber: station.getSerial(),
            connected: result,
          };
        } else {
          throw new UnknownCommandError(command);
        }
      }
      case StationCommand.isConnectedLegacy: {
        if (client.schemaVersion <= 12) {
          const result = station.isConnected();
          return { connected: result };
        } else {
          throw new UnknownCommandError(command);
        }
      }
      case StationCommand.getCameraInfo:
        await station.getCameraInfo();
        return client.schemaVersion >= 13 ? { async: true } : {};
      case StationCommand.getStorageInfo:
        await station.getStorageInfoEx();
        return client.schemaVersion >= 13 ? { async: true } : {};
      case StationCommand.connect:
        await station.connect().catch((error) => {
          throw error;
        });
        return {};
      case StationCommand.disconnect:
        station.close();
        return {};
      case StationCommand.getPropertiesMetadata: {
        const properties = station.getPropertiesMetadata();

        if (client.schemaVersion <= 3) {
          return { properties: properties };
        } else if (client.schemaVersion >= 4) {
          return {
            serialNumber: station.getSerial(),
            properties: properties,
          };
        } else {
          return {
            serialNumber: station.getSerial(),
            properties: dumpStationPropertiesMetadata(
              station,
              client.schemaVersion,
            ),
          };
        }
      }
      case StationCommand.getProperties: {
        const properties = station.getProperties();

        if (client.schemaVersion <= 3) {
          return { properties: properties };
        } else if (client.schemaVersion >= 4) {
          return {
            serialNumber: station.getSerial(),
            properties: properties,
          };
        } else {
          return {
            serialNumber: station.getSerial(),
            properties: dumpStationProperties(
              station,
              client.schemaVersion,
            ) as unknown as Record<string, unknown>,
          };
        }
      }
      case StationCommand.setProperty:
        await driver
          .setStationProperty(
            serialNumber,
            (message as IncomingCommandSetProperty).name,
            (message as IncomingCommandSetProperty).value,
          )
          .catch((error) => {
            throw error;
          });
        return client.schemaVersion >= 13 ? { async: true } : {};
      case StationCommand.triggerAlarm:
        if (client.schemaVersion >= 3) {
          station.triggerStationAlarmSound(
            (message as IncomingCommandTriggerAlarm).seconds,
          );
          return client.schemaVersion >= 13 ? { async: true } : {};
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.resetAlarm:
        if (client.schemaVersion >= 3) {
          station.resetStationAlarmSound();
          return client.schemaVersion >= 13 ? { async: true } : {};
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.hasProperty: {
        if (client.schemaVersion >= 3) {
          const result = station.hasProperty(
            (message as IncomingCommandHasProperty).propertyName,
          );

          if (client.schemaVersion === 3) {
            return { exists: result };
          } else if (client.schemaVersion >= 4) {
            return {
              serialNumber: station.getSerial(),
              exists: result,
            };
          } else {
            throw new UnknownCommandError(command);
          }
        } else {
          throw new UnknownCommandError(command);
        }
      }
      case StationCommand.hasCommand: {
        if (client.schemaVersion >= 3) {
          const result = station.hasCommand(
            (message as IncomingCommandHasCommand).commandName,
          );

          if (client.schemaVersion === 3) {
            return { exists: result };
          } else if (client.schemaVersion >= 4) {
            return {
              serialNumber: station.getSerial(),
              exists: result,
            };
          } else {
            throw new UnknownCommandError(command);
          }
        } else {
          throw new UnknownCommandError(command);
        }
      }
      case StationCommand.getCommands: {
        if (client.schemaVersion >= 3) {
          const result = station.getCommands();

          if (client.schemaVersion === 3) {
            return { commands: result };
          } else if (client.schemaVersion >= 4) {
            return {
              serialNumber: station.getSerial(),
              commands: result,
            };
          } else {
            throw new UnknownCommandError(command);
          }
        } else {
          throw new UnknownCommandError(command);
        }
      }
      case StationCommand.chime:
        if (client.schemaVersion >= 15) {
          const ringtone = (message as IncomingCommandChime).ringtone;
          station.chimeHomebase(ringtone !== undefined ? ringtone : 0);
          return { async: true };
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.downloadImage:
        if (client.schemaVersion >= 17) {
          const file = (message as IncomingCommandDownloadImage).file;
          station.downloadImage(file);
          return { async: true };
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.databaseQueryLatestInfo:
        if (client.schemaVersion >= 18) {
          station.databaseQueryLatestInfo();
          return { async: true };
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.databaseQueryAicEvents:
        if (client.schemaVersion >= 21) {
          const aicMessage = message as IncomingCommandDatabaseQueryAicEvents;
          const startDate = new Date(aicMessage.startDate);
          const endDate = new Date(aicMessage.endDate);
          // The current app labels this `event.t9000.event_data`, but its `edgeDataCenter`
          // implementation dispatches the query to the HomeBase database. It is not an
          // `/app/event/...` Mega REST endpoint. Use the native station command directly with the
          // app-exact payload; cloud identity and inventory remain on Mega.
          station.databaseQueryAicEvents(startDate, endDate, aicMessage.count);
          return { async: true };
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.databaseQueryLocal:
        if (client.schemaVersion >= 18) {
          const serialNumbers = (message as IncomingCommandDatabaseQueryLocal)
            .serialNumbers;
          const startDate = parse(
            (message as IncomingCommandDatabaseQueryLocal).startDate,
            "YYYYMMDD",
          );
          const endDate = parse(
            (message as IncomingCommandDatabaseQueryLocal).endDate,
            "YYYYMMDD",
          );
          const eventType = (message as IncomingCommandDatabaseQueryLocal)
            .eventType;
          const detectionType = (message as IncomingCommandDatabaseQueryLocal)
            .detectionType;
          const storageType = (message as IncomingCommandDatabaseQueryLocal)
            .storageType;
          station.databaseQueryLocal(
            serialNumbers,
            startDate,
            endDate,
            eventType,
            detectionType,
            storageType,
            (message as IncomingCommandDatabaseQueryLocal).paginateDay === true,
          );
          return { async: true };
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.databaseQueryByDate:
        if (client.schemaVersion >= 18) {
          const serialNumbers = (message as IncomingCommandDatabaseQueryByDate)
            .serialNumbers;
          const startDate = parse(
            (message as IncomingCommandDatabaseQueryByDate).startDate,
            "YYYYMMDD",
          );
          const endDate = parse(
            (message as IncomingCommandDatabaseQueryByDate).endDate,
            "YYYYMMDD",
          );
          const eventType = (message as IncomingCommandDatabaseQueryByDate)
            .eventType;
          const detectionType = (message as IncomingCommandDatabaseQueryByDate)
            .detectionType;
          const storageType = (message as IncomingCommandDatabaseQueryByDate)
            .storageType;
          station.databaseQueryByDate(
            serialNumbers,
            startDate,
            endDate,
            eventType,
            detectionType,
            storageType,
          );
          return { async: true };
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.databaseCountByDate:
        if (client.schemaVersion >= 18) {
          const startDate = parse(
            (message as IncomingCommandDatabaseCountByDate).startDate,
            "YYYYMMDD",
          );
          const endDate = parse(
            (message as IncomingCommandDatabaseCountByDate).endDate,
            "YYYYMMDD",
          );
          station.databaseCountByDate(startDate, endDate);
          return { async: true };
        } else {
          throw new UnknownCommandError(command);
        }
      case StationCommand.databaseDelete:
        if (client.schemaVersion >= 18) {
          const ids = (message as IncomingCommandDatabaseDelete).ids;
          station.databaseDelete(ids);
          return { async: true };
        } else {
          throw new UnknownCommandError(command);
        }
      default:
        throw new UnknownCommandError(command);
    }
  }
}
