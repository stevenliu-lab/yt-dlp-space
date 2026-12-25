CREATE TABLE job_chunks (
  job_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (job_id, chunk_index)
);
