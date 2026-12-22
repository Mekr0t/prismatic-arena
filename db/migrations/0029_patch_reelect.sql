-- Elect only processes the current patch, so a boundary move left the older
-- patch that lost or gained matches with line_stats counting boards it no longer
-- owns (measured on 19.0: 8,477 counted vs 2,153 real). The flag asks the next
-- elect pass to recount it.
ALTER TABLE patches ADD COLUMN needs_elect boolean NOT NULL DEFAULT false;
