ALTER TABLE execution_steps ADD COLUMN final_outcome TEXT CHECK(final_outcome IS NULL OR json_valid(final_outcome));
