// yt-dlp 下載器 actions — the original ~/workspace/yt-dlp-space program
// (貼連結、取得資訊、選格式與畫質、下載、完成後下載檔案) as typed actions.
// Subprocess work lives in privileged.ts; each privileged call runs in a
// fresh sandbox, so a download completes inside one call and the finished
// file is stored in ctx.blobs for the client to save.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, lt, ne } from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

const urlField = z.string().trim().min(1, "請輸入網址").max(2048);
const CONTENT_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  mp3: "audio/mpeg",
  webm: "video/webm",
  mkv: "video/x-matroska",
  m4a: "audio/mp4",
};

function sanitizeFilename(title: string | null, jobId: string, ext: string): string {
  const base = (title ?? "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .trim()
    .slice(0, 120);
  return `${base || jobId}.${ext}`;
}

// Fetch the thumbnail server-side and serve our own copy; the remote CDN
// URL yt-dlp reports is never rendered directly.
async function ownThumbnail(ctx: Ctx, thumbnailUrl: string | null): Promise<string | null> {
  if (!thumbnailUrl) return null;
  try {
    const parsed = new URL(thumbnailUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const res = await fetch(thumbnailUrl, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.startsWith("image/")) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 5 * 1024 * 1024) return null;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(thumbnailUrl));
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const key = `thumbs/${hash}`;
    await ctx.blobs.put(key, bytes, { contentType });
    return await ctx.blobs.getUrl(key);
  } catch {
    return null;
  }
}

// The finished file is deleted immediately once the user takes it (the
// client calls deleteJobFile right after saving), not left sitting in the
// space. RETENTION_MS is only a backstop for files that are never taken:
// a scheduled cleanupExpired run sweeps every 5 minutes, and
// getInfo/startDownload/getJob also sweep opportunistically so an
// abandoned file still disappears even if a scheduled run is missed.
const RETENTION_MS = 15 * 60 * 1000;

// A downloading job whose agent has reported no progress for this long is
// dead (session recycled, host gone). The agent reports progress about
// every 30s while yt-dlp runs and on every file chunk, so 20 minutes of
// silence is not a slow download. Marking it failed matters now that the
// client persists and restores the job id: a stuck job must not lock the
// restored page in "下載中" forever.
const STALE_DOWNLOAD_MS = 20 * 60 * 1000;

async function cleanupExpired(ctx: Ctx): Promise<{ deletedJobs: number; deletedFiles: number }> {
  const cutoffMs = Date.now() - RETENTION_MS;
  const cutoff = new Date(cutoffMs);
  const db = ctx.db<typeof schema>();
  let deletedJobs = 0;
  let deletedFiles = 0;
  let timedOutJobs = 0;
  try {
    const stale = await db
      .select()
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.status, "downloading"),
          lt(schema.jobs.updatedAt, new Date(Date.now() - STALE_DOWNLOAD_MS)),
        ),
      );
    for (const job of stale) {
      await db
        .update(schema.jobs)
        .set({
          status: "failed",
          message: "下載中斷或逾時，請重新下載",
          updatedAt: new Date(),
        })
        .where(eq(schema.jobs.id, job.id));
      timedOutJobs++;
    }
  } catch {
    // Cleanup must never break the action that triggered it.
  }
  try {
    const expired = await db
      .select()
      .from(schema.jobs)
      .where(and(ne(schema.jobs.status, "downloading"), lt(schema.jobs.updatedAt, cutoff)));
    for (const job of expired) {
      if (job.blobKey) {
        try {
          await ctx.blobs.delete(job.blobKey);
          deletedFiles++;
        } catch {
          // Already gone; the blob sweep below is the backstop.
        }
      }
      await db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, job.id));
      await db.delete(schema.jobs).where(eq(schema.jobs.id, job.id));
      deletedJobs++;
    }
  } catch {
    // Cleanup must never break the action that triggered it.
  }
  // Sweep orphaned finished files and thumbnails by blob age, in case a
  // job row was already removed or a thumbnail has no row at all.
  for (const prefix of ["downloads/", "thumbs/"]) {
    try {
      for (const blob of await ctx.blobs.list(prefix)) {
        if (blob.updatedAtMs < cutoffMs) {
          try {
            await ctx.blobs.delete(blob.key);
            deletedFiles++;
          } catch {
            // Best effort; next sweep retries.
          }
        }
      }
    } catch {
      // Best effort; next sweep retries.
    }
  }
  if (deletedJobs > 0 || deletedFiles > 0 || timedOutJobs > 0) ctx.invalidateQueries();
  return { deletedJobs, deletedFiles };
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type JobRow = typeof schema.jobs.$inferSelect;
const QUALITIES = ["best", "1080", "720", "480", "360"] as const;
type Quality = (typeof QUALITIES)[number];

// Everything the client needs to rebuild the form and the download
// button from a job alone, after a reload or on a fresh page.
async function jobSnapshot(ctx: Ctx, job: JobRow) {
  return {
    jobId: job.id,
    url: job.url,
    format: job.format,
    quality: (QUALITIES.includes(job.quality as Quality) ? job.quality : "best") as Quality,
    title: job.title,
    status: job.status,
    progress: job.progress,
    message: job.message,
    downloadUrl: job.blobKey ? await ctx.blobs.getUrl(job.blobKey) : null,
    filename: job.filename,
    fileSize: job.fileSize,
    startedAtMs: job.createdAt.getTime(),
  };
}

const jobSnapshotSchema = z.object({
  jobId: z.string(),
  url: z.string(),
  format: z.enum(["video", "audio"]),
  quality: z.enum(QUALITIES),
  title: z.string().nullable(),
  status: z.enum(["downloading", "completed", "failed"]),
  progress: z.number(),
  message: z.string(),
  downloadUrl: z.string().nullable(),
  filename: z.string().nullable(),
  fileSize: z.number().nullable(),
  startedAtMs: z.number(),
});

// Downloads never run inside the startDownload request: the daemon caps a
// request at 30s wall-clock, and most downloads take longer. Instead the
// user's agent downloads in the background on the host with the original
// ytvenv yt-dlp, reports progress through updateJobProgress, and delivers
// the file back in base64 chunks through the actions below; the client
// polls getJob until the job completes or fails.
async function startAgentDownload(
  ctx: Ctx,
  jobId: string,
  args: { url: string; format: "video" | "audio"; quality: string; title: string | null },
  pendingMessage = "背景下載中",
) {
  const ext = args.format === "audio" ? "mp3" : "mp4";
  const formatArgs =
    args.format === "audio"
      ? "-f bestaudio -x --audio-format mp3 --postprocessor-args '-b:a 128k'"
      : args.quality === "best"
        ? "-f 'bestvideo+bestaudio/best' --merge-output-format mp4"
        : `-f 'bestvideo[height<=${args.quality}]+bestaudio/best[height<=${args.quality}]' --merge-output-format mp4`;
  const filename = args.title ? sanitizeFilename(args.title, jobId, ext) : null;
  const quotedUrl = `'${args.url.replace(/'/g, `'\\''`)}'`;
  const message = [
    `Download a media file for the yt-dlp 下載器 space (slug: ${ctx.slug}) and deliver it back through its actions. Work efficiently; do not ask the user anything.`,
    ``,
    `1. First call artifact action updateJobProgress on slug ${ctx.slug} with {"jobId":"${jobId}","progress":1,"message":"下載中"} so the UI shows the job started.`,
    ...(filename
      ? []
      : [
          `2. Get the title for the saved filename: yt-dlp (resolve it first: command -v yt-dlp, else ~/workspace/tools/ytvenv/bin/yt-dlp, else pip install yt-dlp; add --js-runtimes node:$(command -v node) if node exists) --print title --simulate --no-warnings --no-playlist ${quotedUrl} — sanitize it by replacing <>:"/\\|?* and control characters with _ and trimming to 120 chars, then use "<title>.${ext}" as the filename in step 7; if that lookup fails, use "${jobId}.${ext}".`,
        ]),
    `${filename ? 2 : 3}. Run exactly: mkdir -p ~/workspace/yt-dlp-space/downloads && yt-dlp (same resolved binary as above; add --js-runtimes node:$(command -v node) and --ffmpeg-location $(command -v ffmpeg) when available) ${formatArgs} --no-warnings --no-playlist --newline -o ~/workspace/yt-dlp-space/downloads/${jobId}.${ext} ${quotedUrl}`,
    `   If that fails with HTTP 403, retry once with the alternate format selector ${args.format === "audio" ? "'-f bestaudio[ext=m4a]/bestaudio/best -x --audio-format mp3'" : "'-f best[ext=mp4]/best --merge-output-format mp4'"} before reporting failure.`,
    `   Run it in the background redirecting output to /tmp/${jobId}.log, and while it runs, every ~30 seconds read the last [download] percent from the log and call artifact action updateJobProgress on slug ${ctx.slug} with {"jobId":"${jobId}","progress":<percent>,"message":"下載中 <percent>%"}. Skip progress calls if the download finishes quickly.`,
    `${filename ? 3 : 4}. If anything fails at any step (tool missing, command error, file not found), you MUST call action failJob with {"jobId":"${jobId}","message":"下載失敗：<last ERROR line>"} and stop.`,
    `${filename ? 4 : 5}. On success, split the file into 8MB pieces: cd ~/workspace/yt-dlp-space/downloads && split -b 8M ${jobId}.${ext} ${jobId}.part-  (pieces are named ${jobId}.part-aa, -ab, ... in order).`,
    `${filename ? 5 : 6}. For each piece in order, call action appendJobChunk with {"jobId":"${jobId}","index":<0-based index>,"totalChunks":<piece count>,"dataBase64":{"$file":"$HOME/workspace/yt-dlp-space/downloads/<piece name>" (expand $HOME to the real home path)}}.`,
    `${filename ? 6 : 7}. Call action completeJob with {"jobId":"${jobId}","totalChunks":<piece count>,"filename":${filename ? JSON.stringify(filename) : `"<filename from step 2>"`},"ext":"${ext}"}.`,
    `${filename ? 7 : 8}. Delete the downloaded file and pieces, then stop. Do not message the user; the space UI shows progress and the finished download.`,
  ].join("\n");
  const spawned = await ctx.agent.spawnTask(message, { dedupeKey: `yt-dlp-${jobId}` });
  if (!spawned.ok) {
    await ctx
      .db<typeof schema>()
      .update(schema.jobs)
      .set({ status: "failed", message: "無法啟動背景下載", updatedAt: new Date() })
      .where(eq(schema.jobs.id, jobId));
    return {
      ok: false,
      pending: false,
      jobId,
      error: "背景下載啟動失敗，請再試一次",
      downloadUrl: null,
      filename: null,
      fileSize: null,
    };
  }
  await ctx
    .db<typeof schema>()
    .update(schema.jobs)
    .set({ message: pendingMessage, updatedAt: new Date() })
    .where(eq(schema.jobs.id, jobId));
  return {
    ok: true,
    pending: true,
    jobId,
    error: null,
    downloadUrl: null,
    filename,
    fileSize: null,
  };
}

export const Actions = {
  getInfo: defineAction({
    description: "取得連結的影片資訊（標題、長度、縮圖），不下載檔案。",
    request: z.object({ url: urlField }),
    response: z.object({
      ok: z.boolean(),
      title: z.string().nullable(),
      duration: z.number().nullable(),
      thumbnailUrl: z.string().nullable(),
      error: z.string().nullable(),
    }),
    privileged: [privileged.fetchInfo],
    async handler(ctx, args) {
      await cleanupExpired(ctx);
      const info = await ctx.executePrivileged(privileged.fetchInfo, {
        url: args.url,
        spaceDir: ctx.spaceDir,
      });
      if (!info.ok) {
        return { ok: false, title: null, duration: null, thumbnailUrl: null, error: info.error };
      }
      return {
        ok: true,
        title: info.title,
        duration: info.duration,
        thumbnailUrl: await ownThumbnail(ctx, info.thumbnailUrl),
        error: null,
      };
    },
  }),

  startDownload: defineAction({
    description:
      "啟動背景下載任務（影片 MP4 可選畫質，或 MP3 音訊），立即回傳 jobId 不等待下載完成；進度與完成後的檔案連結用 getJob 輪詢取得。",
    request: z.object({
      url: urlField,
      format: z.enum(["video", "audio"]),
      quality: z.enum(["best", "1080", "720", "480", "360"]).default("best"),
      title: z.string().max(500).nullable().default(null),
    }),
    response: z.object({
      ok: z.boolean(),
      pending: z.boolean(),
      jobId: z.string().nullable(),
      error: z.string().nullable(),
      downloadUrl: z.string().nullable(),
      filename: z.string().nullable(),
      fileSize: z.number().nullable(),
    }),
    async handler(ctx, args) {
      // Never download (or even look up the title) inside this request:
      // the daemon kills requests over 30s wall-clock, which is exactly
      // the failure the user hit. Create the job, hand it to the
      // background agent, and return right away; the client polls getJob.
      await cleanupExpired(ctx);
      // Unguessable id: it doubles as the capability token for getJob and
      // deleteJobFile, so nobody can read or delete another viewer's job
      // by guessing a timestamp-based id.
      const jobId = crypto.randomUUID();
      await ctx.db<typeof schema>().insert(schema.jobs).values({
        id: jobId,
        url: args.url,
        format: args.format,
        quality: args.quality,
        title: args.title,
        status: "downloading",
        progress: 0,
        message: "背景下載中",
      });
      return startAgentDownload(ctx, jobId, args);
    },
  }),
  getJob: defineAction({
    description:
      "查詢背景下載任務的狀態、進度與訊息，並回傳網址/格式/畫質讓重新載入的頁面恢復表單；完成時附上檔案下載連結。",
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: z.object({
      status: z.enum(["downloading", "completed", "failed"]),
      progress: z.number(),
      message: z.string(),
      downloadUrl: z.string().nullable(),
      filename: z.string().nullable(),
      fileSize: z.number().nullable(),
      url: z.string().nullable(),
      format: z.enum(["video", "audio"]).nullable(),
      quality: z.enum(QUALITIES).nullable(),
      title: z.string().nullable(),
      startedAtMs: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) {
        return {
          status: "failed" as const,
          progress: 0,
          message: "找不到此作業",
          downloadUrl: null,
          filename: null,
          fileSize: null,
          url: null,
          format: null,
          quality: null,
          title: null,
          startedAtMs: null,
        };
      }
      if (job.status !== "downloading" && job.updatedAt.getTime() < Date.now() - RETENTION_MS) {
        await cleanupExpired(ctx);
        const snapshot = await jobSnapshot(ctx, job);
        return {
          status: "failed" as const,
          progress: 0,
          message: "檔案已自動刪除，請重新下載",
          downloadUrl: null,
          filename: null,
          fileSize: null,
          url: snapshot.url,
          format: snapshot.format,
          quality: snapshot.quality,
          title: snapshot.title,
          startedAtMs: snapshot.startedAtMs,
        };
      }
      await cleanupExpired(ctx);
      // Re-read after cleanup: it may have just timed out a stale
      // downloading job, and the client should see that immediately.
      const [fresh] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      const snapshot = await jobSnapshot(ctx, fresh ?? job);
      return {
        status: snapshot.status,
        progress: snapshot.progress,
        message: snapshot.message,
        downloadUrl: snapshot.downloadUrl,
        filename: snapshot.filename,
        fileSize: snapshot.fileSize,
        url: snapshot.url,
        format: snapshot.format,
        quality: snapshot.quality,
        title: snapshot.title,
        startedAtMs: snapshot.startedAtMs,
      };
    },
  }),

  getLatestJob: defineAction({
    description:
      "回傳最近一個下載任務（網址、格式、狀態、完成檔案連結），讓遺失本地狀態的頁面恢復；只回給空間擁有者。",
    request: z.object({}),
    response: z.object({ job: jobSnapshotSchema.nullable() }),
    async handler(ctx) {
      // The latest job reveals what was downloaded and hands out the
      // finished file, so it is owner-only. Guests of a shared copy
      // still recover their own state from their browser storage.
      if (!ctx.viewer?.isOwner) return { job: null };
      await cleanupExpired(ctx);
      const [job] = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.jobs)
        .orderBy(desc(schema.jobs.createdAt))
        .limit(1);
      if (!job) return { job: null };
      return { job: await jobSnapshot(ctx, job) };
    },
  }),

  updateJobProgress: defineAction({
    description: "背景下載 agent 回報進度百分比與訊息，供下載器 UI 顯示。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      progress: z.number().min(0).max(100),
      message: z.string().max(500),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await ctx
        .db<typeof schema>()
        .update(schema.jobs)
        .set({ progress: args.progress, message: args.message, updatedAt: new Date() })
        .where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  appendJobChunk: defineAction({
    description: "背景下載 agent 分段傳回完成檔案的 base64 切片（每段至多約 8MB）。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      index: z.number().int().min(0).max(10000),
      totalChunks: z.number().int().min(1).max(10000),
      dataBase64: z.string().min(1),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.jobChunks)
        .values({ jobId: args.jobId, chunkIndex: args.index, data: args.dataBase64 })
        .onConflictDoUpdate({
          target: [schema.jobChunks.jobId, schema.jobChunks.chunkIndex],
          set: { data: args.dataBase64 },
        });
      await db
        .update(schema.jobs)
        .set({
          progress: 90 + (9 * (args.index + 1)) / args.totalChunks,
          message: `傳送檔案中 ${args.index + 1}/${args.totalChunks}`,
          updatedAt: new Date(),
        })
        .where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  completeJob: defineAction({
    description: "背景下載 agent 傳完所有切片後呼叫：組裝檔案存入 blob 並標記任務完成。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      totalChunks: z.number().int().min(1).max(10000),
      filename: z.string().min(1).max(300),
      ext: z.enum(["mp4", "mp3", "webm", "mkv", "m4a"]),
    }),
    response: z.object({ ok: z.boolean(), fileSize: z.number().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const chunks = await db
        .select()
        .from(schema.jobChunks)
        .where(eq(schema.jobChunks.jobId, args.jobId))
        .orderBy(asc(schema.jobChunks.chunkIndex));
      if (chunks.length !== args.totalChunks) {
        return { ok: false, fileSize: null };
      }
      const parts = chunks.map((chunk) => base64ToBytes(chunk.data));
      const fileSize = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(fileSize);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      const blobKey = `downloads/${args.jobId}.${args.ext}`;
      await ctx.blobs.put(blobKey, bytes, {
        contentType: CONTENT_TYPES[args.ext] ?? "application/octet-stream",
      });
      await db.batch([
        db
          .update(schema.jobs)
          .set({
            status: "completed",
            progress: 100,
            message: "下載完成",
            blobKey,
            filename: args.filename,
            fileSize,
            updatedAt: new Date(),
          })
          .where(eq(schema.jobs.id, args.jobId)),
        db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, args.jobId)),
      ]);
      ctx.invalidateQueries();
      return { ok: true, fileSize };
    },
  }),

  failJob: defineAction({
    description: "背景下載 agent 回報下載失敗與原因。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      message: z.string().min(1).max(1000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await ctx
        .db<typeof schema>()
        .update(schema.jobs)
        .set({ status: "failed", message: args.message, updatedAt: new Date() })
        .where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteJobFile: defineAction({
    description:
      "使用者取走（儲存）完成檔案後立刻刪除伺服器暫存：檔案 blob、切片與任務紀錄一併刪掉，不等自動清理。",
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (job?.blobKey) {
        try {
          await ctx.blobs.delete(job.blobKey);
        } catch {
          // Already gone; the cleanup sweep is the backstop.
        }
      }
      await db.batch([
        db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, args.jobId)),
        db.delete(schema.jobs).where(eq(schema.jobs.id, args.jobId)),
      ]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  cleanupExpired: defineAction({
    description:
      "兜底清理：刪除完成但未被取走、或失敗超過 15 分鐘的下載任務、檔案與縮圖（排程每 5 分鐘自動執行）；正常取走的檔案由 deleteJobFile 立刻刪除。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      deletedJobs: z.number(),
      deletedFiles: z.number(),
    }),
    async handler(ctx) {
      const { deletedJobs, deletedFiles } = await cleanupExpired(ctx);
      return { ok: true, deletedJobs, deletedFiles };
    },
  }),
} satisfies ActionsModule;
