import { integer, maxValue, minValue, number, object, optional, pipe, string, transform } from 'valibot';

import {
  adminContactValid,
  adminEntries,
  adminIdsValid,
  adminStorageAlertValid,
  adminWebhookValid,
} from '../core/config/admin';
import { loginComplete, loginEntries, sessionSecretLongEnough } from '../core/config/login';
import { roomStorageEntries, roomStorageValid } from '../core/config/rooms';

const backupSetting = (fallback: string, max: number) =>
  pipe(optional(string(), fallback), transform(Number), number(), integer(), minValue(1), maxValue(max));

export const envSchema = pipe(
  object({
    ACCESS_CONTROL_ALLOW_ORIGIN: string(),
    ROOM_RETENTION_HOURS: pipe(string(), transform(Number), number(), integer(), minValue(1)),
    BACKUP_INTERVAL_MINUTES: backupSetting('30', 1440),
    BACKUP_AUTO_KEEP: backupSetting('20', 1000),
    BACKUP_MANUAL_KEEP: backupSetting('5', 1000),
    ...loginEntries,
    ...adminEntries,
    ...roomStorageEntries,
  }),
  loginComplete(),
  sessionSecretLongEnough(),
  adminIdsValid(),
  adminWebhookValid(),
  adminStorageAlertValid(),
  roomStorageValid(),
  adminContactValid()
);
