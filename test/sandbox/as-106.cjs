'use strict';
// Reshapes a demo results database the way DriverDuel 1.0.6 leaves it, for the
// upgrade test: none of the columns and tables added since, What's new never seen, and runs
// whose start was found either way (1.0.7 fills in each run's method from that).
//   node test/sandbox/as-106.cjs <results.db>
const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync(process.argv[2]);
d.exec(`ALTER TABLE runs DROP COLUMN method;
  ALTER TABLE runs DROP COLUMN first_frame_s;
  DROP TABLE session_logs;
  DROP TABLE watches;
  ${['steady_pct', 'slow_frames', 'smooth_gpu', 'clues', 'pacing', 'detect_v', 'refresh_hz', 'deep'].map((c) => `ALTER TABLE runs DROP COLUMN ${c};`).join(' ')}
  DELETE FROM settings WHERE key = 'whatsNewSeen';
  UPDATE runs SET start_how = CASE WHEN id % 2 = 0 THEN 'steady' ELSE 'fallback' END;
  PRAGMA wal_checkpoint(TRUNCATE);`);
d.close();
