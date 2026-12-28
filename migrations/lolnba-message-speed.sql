-- Review only. No automatic migration or production execution.
CREATE TABLE IF NOT EXISTS lolnba_message_speed (
 singleton boolean PRIMARY KEY DEFAULT TRUE CHECK (singleton),
 mode text NOT NULL CHECK (mode IN ('low','medium','high')),
 revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0)
);
INSERT INTO lolnba_message_speed (singleton,mode,revision) VALUES (true,'low',0) ON CONFLICT DO NOTHING;
