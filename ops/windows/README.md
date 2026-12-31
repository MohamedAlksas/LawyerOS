# Windows LAN Encrypted Backup Pull (T20 Pilot)

This folder configures the scheduled pull of **client-side encrypted** `restic` backup generations from the home Linux server to the designated Windows backup PC (father's PC) over restricted, read-only SFTP.

## Critical warnings

- **Do NOT assume the developer PC is the father's PC.** Only register the scheduled task on the designated local backup PC after explicit owner authorization.
- **Do NOT place `destinationDir` inside OneDrive, Google Drive, Dropbox, or iCloud Drive.** `lan-pull.mjs` explicitly rejects synced folders (`SYNCED_DESTINATION_FORBIDDEN`).
- **No decryption keys belong on this PC.** Never store `RESTIC_PASSWORD`, `PARTY_IDENTITY_*`, `BETTER_AUTH_SECRET`, or the unencrypted escrow bundle here.
- **Disabled by default.** `register-backup-pull-task.ps1` creates the task disabled unless `-Enabled` is explicitly passed.

## Setup (operator only, after owner approval)

1. Choose a local non-synced folder (for example `D:\LawOfficeEncryptedBackups`).
2. Place the restricted SFTP client key and pinned `known_hosts` file outside the repo and outside synced folders.
3. Create `C:\ProgramData\LawOfficeBackup\lan-pull-config.json` containing only non-secret paths:
   ```json
   {
     "destinationDir": "D:\\LawOfficeEncryptedBackups",
     "statusLedgerPath": "C:\\ProgramData\\LawOfficeBackup\\replication-status.json",
     "sftpConfig": {
       "host": "192.168.1.50",
       "port": 22,
       "user": "lawoffice-backup-ro",
       "identityFile": "C:\\ProgramData\\LawOfficeBackup\\id_ed25519_backup_ro",
       "knownHostsPath": "C:\\ProgramData\\LawOfficeBackup\\known_hosts_pinned"
     }
   }
   ```
4. Preview XML without touching Task Scheduler:
   ```powershell
   .\register-backup-pull-task.ps1 -DryRun -OutputXmlPath .\preview-task.xml
   ```
5. Register disabled by default (applies restricted `icacls` ACL on `destinationDir`):
   ```powershell
   .\register-backup-pull-task.ps1 -ConfigPath C:\ProgramData\LawOfficeBackup\lan-pull-config.json -DestinationDir D:\LawOfficeEncryptedBackups
   ```

## Rollback / Uninstall

```powershell
.\register-backup-pull-task.ps1 -Uninstall
```

Uninstalling the scheduled task does **not** delete previously pulled encrypted generations.
