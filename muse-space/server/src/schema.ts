import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per download job the user starts. The finished file lives in
// ctx.blobs under blob_key; the row tracks status/progress for polling.
export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  url: text("url").notNull(),
  format: text("format", { enum: ["video", "audio"] }).notNull(),
  quality: text("quality").notNull(),
  title: text("title"),
  status: text("status", { enum: ["downloading", "completed", "failed"] }).notNull(),
  progress: real("progress").notNull().default(0),
  message: text("message").notNull().default(""),
  blobKey: text("blob_key"),
  filename: text("filename"),
  fileSize: integer("file_size"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Base64 slices of a large finished file, delivered by the agent fallback
// path and assembled into ctx.blobs by completeJob, then deleted.
export const jobChunks = sqliteTable("job_chunks", {
  jobId: text("job_id").notNull(),
  chunkIndex: integer("chunk_index").notNull(),
  data: text("data").notNull(),
});
