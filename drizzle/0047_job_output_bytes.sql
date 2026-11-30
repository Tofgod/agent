ALTER TABLE background_job_truncation ADD COLUMN log_through_seq INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
DROP TRIGGER job_output_truncated;
--> statement-breakpoint
CREATE TRIGGER job_output_truncated AFTER DELETE ON background_job_output
BEGIN
  INSERT INTO background_job_truncation(job_id,through_seq,log_through_seq)
  VALUES(OLD.job_id,CASE WHEN OLD.channel<>'log' THEN OLD.seq ELSE 0 END,CASE WHEN OLD.channel='log' THEN OLD.seq ELSE 0 END)
  ON CONFLICT(job_id) DO UPDATE SET through_seq=MAX(through_seq,excluded.through_seq),
    log_through_seq=MAX(log_through_seq,excluded.log_through_seq);
END;
--> statement-breakpoint
DROP TRIGGER job_output_bound;
--> statement-breakpoint
CREATE TRIGGER job_output_bound AFTER INSERT ON background_job_output
BEGIN
  DELETE FROM background_job_output WHERE job_id=NEW.job_id AND seq IN (
    SELECT seq FROM (
      SELECT seq,SUM(bytes) OVER (ORDER BY seq DESC ROWS UNBOUNDED PRECEDING) AS retained FROM (
        SELECT seq,LENGTH(CAST(line AS BLOB)) + CASE WHEN fragment=0 AND
          ROW_NUMBER() OVER (PARTITION BY channel ORDER BY seq DESC)>1 THEN 1 ELSE 0 END AS bytes
        FROM background_job_output WHERE job_id=NEW.job_id AND (channel='log')=(NEW.channel='log')
      )
    ) WHERE retained > (
      SELECT CASE WHEN NEW.channel='log' THEN 262144
        ELSE MIN(262144,MAX(1,COALESCE(json_extract(payload,'$.backgroundOutputLimitBytes'),262144))) END
      FROM runs WHERE id=NEW.job_id
    )
  );
END;
