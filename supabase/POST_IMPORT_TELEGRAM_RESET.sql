-- Run this AFTER the full Firebase JSON backup has been imported into Supabase
-- and BEFORE enabling the Netlify scheduled Telegram worker.
--
-- The current v328 in-app full backup exports the settings/telegramAccess parent
-- document and settings/notifications parent/history, but it does not export
-- the nested Telegram subscriber and worker-state subcollections. Clear the
-- saved schedule migration cursors so the worker rebuilds orderStates quietly
-- from the imported orders. This avoids replaying old orders as fresh alerts.
-- Existing preferences, templates, delivery thresholds and notification history
-- are preserved.

update public.vastrram_documents
set data = data - array[
      'telegramReadOptimizedMigrationStartedAt',
      'telegramReadOptimizedMigrationCursor',
      'telegramReadOptimizedMigrationPrefsFingerprint',
      'telegramReadOptimizedMigrationProcessedAt',
      'telegramBaselineInitializedAt',
      'telegramReadOptimizedScheduleInitializedAt',
      'telegramReadOptimizedSchedulePrefsFingerprint',
      'telegramLastOrderFallbackScanAt',
      'telegramFallbackScanStartAt',
      'telegramFallbackCursorUpdatedAt',
      'telegramFallbackCursorDocId'
    ]::text[],
    version = version + 1,
    updated_at = now()
where path = 'settings/notifications';

-- Expected result: UPDATE 1 when the notifications settings document exists.
-- UPDATE 0 means that document was not present in the exported backup; the
-- scheduled worker will create it when notification settings are first saved.
