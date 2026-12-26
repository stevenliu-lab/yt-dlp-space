// yt-dlp 下載器 — faithful port of ~/workspace/yt-dlp-space/index.html:
// 貼連結 → 取得資訊 → 選格式與畫質 → 下載進度 → 下載檔案。
//
// 畫面狀態持久化：網址、格式、畫質、任務編號存在 localStorage，頁面重新
// 載入、切換 App、離開再回來都會恢復並繼續輪詢 getJob，完成後下載按鈕
// 還在。localStorage 被清掉時，改向伺服器問最近一個任務（getLatestJob，
// 只回給空間擁有者）接回來。
//
// 暫存刪除：使用者一取走（儲存）完成檔案，立刻呼叫 deleteJobFile 刪掉
// 伺服器上的檔案與任務紀錄，不等自動清理；只有沒被取走的檔案才由
// 伺服器的兜底清理在一段時間後刪掉。

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type DownloadResult = ApiResponse<typeof api, "startDownload">;
type Format = "video" | "audio";
type Quality = "best" | "1080" | "720" | "480" | "360";
const QUALITIES: Quality[] = ["best", "1080", "720", "480", "360"];

type VideoInfo = {
  url: string;
  title: string | null;
  duration: number | null;
  thumbnailUrl: string | null;
};

type PersistedState = {
  url: string;
  format: Format;
  quality: Quality;
  jobId: string | null;
  // A job the user cleared (or that expired) must not be resurrected by
  // the server-side latest-job recovery on the next load.
  dismissedJobId: string | null;
  info: { url: string; title: string | null; duration: number | null } | null;
};

const STORAGE_KEY = "yt-dlp-downloader-state-v1";

function loadPersistedState(): PersistedState {
  const fallback: PersistedState = {
    url: "",
    format: "video",
    quality: "best",
    jobId: null,
    dismissedJobId: null,
    info: null,
  };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    return {
      url: typeof parsed.url === "string" ? parsed.url : "",
      format: parsed.format === "audio" ? "audio" : "video",
      quality: QUALITIES.includes(parsed.quality as Quality)
        ? (parsed.quality as Quality)
        : "best",
      jobId: typeof parsed.jobId === "string" && parsed.jobId ? parsed.jobId : null,
      dismissedJobId:
        typeof parsed.dismissedJobId === "string" && parsed.dismissedJobId
          ? parsed.dismissedJobId
          : null,
      info:
        parsed.info && typeof parsed.info.url === "string"
          ? {
              url: parsed.info.url,
              title: typeof parsed.info.title === "string" ? parsed.info.title : null,
              duration: typeof parsed.info.duration === "number" ? parsed.info.duration : null,
            }
          : null,
    };
  } catch {
    return fallback;
  }
}

function formatDuration(seconds: number): string {
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return (h > 0 ? `${h}:` : "") + `${m}:${s.toString().padStart(2, "0")}`;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function App() {
  // Read once on mount; every change below is written back by the persist
  // effect, so a reload / app switch restores exactly where the user left.
  const [restored] = useState<PersistedState>(loadPersistedState);
  const [url, setUrl] = useState(restored.url);
  const [info, setInfo] = useState<VideoInfo | null>(
    restored.info ? { ...restored.info, thumbnailUrl: null } : null,
  );
  const [format, setFormat] = useState<Format>(restored.format);
  const [quality, setQuality] = useState<Quality>(restored.quality);
  const [result, setResult] = useState<DownloadResult | null>(null);
  const [pendingJobId, setPendingJobId] = useState<string | null>(restored.jobId);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(restored.dismissedJobId);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  // Shown after the user saves the file and the server copy is deleted.
  const [savedNotice, setSavedNotice] = useState(false);
  // The finished file, fetched as soon as the download completes so the
  // save tap can act synchronously inside the user gesture. Fetching on
  // tap and clicking a download link afterwards loses the gesture on
  // mobile webviews, which then just open a media player instead of
  // saving the file.
  const [preparedFile, setPreparedFile] = useState<File | null>(null);
  const [prepareState, setPrepareState] = useState<"idle" | "loading" | "ready" | "failed">("idle");
  // Once the user touches the form, a late latest-job recovery must not
  // overwrite what they typed.
  const interactedRef = useRef(false);
  const adoptedLatestRef = useRef(false);
  const syncedJobRef = useRef<string | null>(null);
  // True while a direct download fetches the file into memory so the
  // server copy can be deleted immediately after, with no waiting.
  const [preparingDirect, setPreparingDirect] = useState(false);

  // Persist form + job state on every change.
  useEffect(() => {
    try {
      const state: PersistedState = {
        url,
        format,
        quality,
        jobId: pendingJobId,
        dismissedJobId,
        info: info ? { url: info.url, title: info.title, duration: info.duration } : null,
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage unavailable (private mode / cleared): the server-side
      // latest-job recovery below is the fallback.
    }
  }, [url, format, quality, pendingJobId, dismissedJobId, info]);

  const getInfo = useMutation({
    mutationFn: (value: string) => api.getInfo({ url: value }),
    onSuccess: (data, value) => {
      if (data.ok) {
        setInfo({
          url: value,
          title: data.title,
          duration: data.duration,
          thumbnailUrl: data.thumbnailUrl,
        });
        setError("");
      } else {
        setInfo(null);
        setError(data.error ?? "取得資訊失敗");
      }
    },
    onError: () => setError("取得資訊失敗，請再試一次"),
  });

  const startDownload = useMutation({
    mutationFn: () =>
      api.startDownload({
        url: url.trim(),
        format,
        quality,
        title: info && info.url === url.trim() ? info.title : null,
      }),
    onSuccess: (data) => {
      if (data.ok && data.jobId) {
        // Persist the job id right away (via state) whether it is still
        // pending or already finished, so a reload keeps polling it and
        // the finished file's download button survives.
        setPendingJobId(data.jobId);
        setDismissedJobId(null);
        setResult(data.pending ? null : data);
        setError("");
      } else {
        setResult(null);
        setError(data.error ?? "下載失敗");
      }
    },
    onError: () => setError("下載失敗，請再試一次"),
  });

  const job = useQuery({
    queryKey: ["job", pendingJobId],
    queryFn: () => api.getJob({ jobId: pendingJobId ?? "" }),
    enabled: pendingJobId !== null,
    // Poll the background job until it reaches a terminal state. This
    // resumes automatically after a reload because pendingJobId is
    // restored from localStorage.
    refetchInterval: (query) =>
      query.state.data?.status === "completed" || query.state.data?.status === "failed" ? false : 3000,
    refetchOnWindowFocus: true,
  });
  const jobData = pendingJobId !== null ? job.data : undefined;
  const refetchJob = job.refetch;

  // Returning from another app: timers may have been throttled while
  // away, so refresh the job state immediately when the page is visible.
  useEffect(() => {
    if (pendingJobId === null) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void refetchJob();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [pendingJobId, refetchJob]);

  // Server-side recovery: no persisted job id (storage cleared, new
  // device, or the page died before startDownload returned the id) —
  // adopt the most recent job if it matches the restored form, or if
  // the form is still blank.
  const latestJob = useQuery({
    queryKey: ["latestJob"],
    queryFn: () => api.getLatestJob({}),
    enabled: restored.jobId === null,
    staleTime: Infinity,
    retry: false,
  });
  useEffect(() => {
    const recovered = latestJob.data?.job;
    if (!recovered || adoptedLatestRef.current || interactedRef.current) return;
    if (recovered.jobId === dismissedJobId) return;
    if (restored.url.trim() && recovered.url !== restored.url.trim()) return;
    adoptedLatestRef.current = true;
    setUrl(recovered.url);
    setFormat(recovered.format);
    setQuality(QUALITIES.includes(recovered.quality as Quality) ? (recovered.quality as Quality) : "best");
    if (recovered.title) {
      setInfo((prev) =>
        prev && prev.url === recovered.url
          ? prev
          : { url: recovered.url, title: recovered.title, duration: null, thumbnailUrl: null },
      );
    }
    setPendingJobId(recovered.jobId);
  }, [latestJob.data, dismissedJobId, restored.url]);

  // A restored job id alone is enough to rebuild the form from the
  // server's copy of the job (once per job, never overwriting typing).
  useEffect(() => {
    if (!jobData || pendingJobId === null || syncedJobRef.current === pendingJobId) return;
    syncedJobRef.current = pendingJobId;
    if (!url.trim() && jobData.url) {
      setUrl(jobData.url);
      if (jobData.format) setFormat(jobData.format);
      if (jobData.quality && QUALITIES.includes(jobData.quality as Quality)) {
        setQuality(jobData.quality as Quality);
      }
    }
    if (jobData.title && jobData.url) {
      setInfo((prev) =>
        prev && prev.url === jobData.url
          ? prev
          : { url: jobData.url ?? "", title: jobData.title, duration: null, thumbnailUrl: null },
      );
    }
  }, [jobData, pendingJobId, url]);

  // A finished file the user never took is deleted by the server's
  // backstop cleanup. If the restored job is gone or expired, drop it
  // (and remember it as dismissed) instead of resurrecting the same
  // error on every load.
  useEffect(() => {
    if (jobData?.status !== "failed" || pendingJobId === null) return;
    const gone =
      jobData.message === "找不到此作業" || jobData.message.includes("已自動刪除");
    if (!gone) return;
    setDismissedJobId(pendingJobId);
    setPendingJobId(null);
    setResult(null);
    setError(jobData.message);
  }, [jobData, pendingJobId]);

  const downloading =
    startDownload.isPending || (pendingJobId !== null && jobData?.status !== "completed" && jobData?.status !== "failed");
  const completed = result?.ok === true || jobData?.status === "completed";
  const downloadUrl = result?.downloadUrl ?? jobData?.downloadUrl ?? null;
  const downloadFilename = result?.filename ?? jobData?.filename ?? null;
  const downloadSize = result?.fileSize ?? jobData?.fileSize ?? null;
  const startedAtMs = jobData?.startedAtMs ?? null;
  useEffect(() => {
    if (!downloading) return;
    const started = startedAtMs ?? Date.now();
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [downloading, startedAtMs]);

  function handleInfo() {
    interactedRef.current = true;
    if (!url.trim()) {
      setError("請輸入網址");
      return;
    }
    setError("");
    getInfo.mutate(url.trim());
  }

  // Delete the server-side copy of a job right now (file blob + row).
  // Fire-and-forget: the backstop cleanup covers a failed call.
  function deleteServerFile(jobId: string | null) {
    if (!jobId) return;
    void api.deleteJobFile({ jobId }).catch(() => {});
  }

  function handleDownload() {
    interactedRef.current = true;
    if (!url.trim()) {
      setError("請輸入網址");
      return;
    }
    // Starting over replaces any previous finished file: delete its
    // server copy immediately instead of leaving it for the cleanup.
    deleteServerFile(pendingJobId ?? result?.jobId ?? null);
    setSavedNotice(false);
    setError("");
    setResult(null);
    setPendingJobId(null);
    startDownload.mutate();
  }

  function clearJobState() {
    // Discarding the job also deletes the server copy immediately.
    deleteServerFile(pendingJobId ?? result?.jobId ?? null);
    if (pendingJobId) setDismissedJobId(pendingJobId);
    setPendingJobId(null);
    setResult(null);
    setError("");
  }

  // The user has taken the file: delete the server copy immediately and
  // return to a clean form (url/info stay, so re-downloading is one tap).
  // The "deleted" notice shows only after the server confirms; on failure
  // the job stays so the user can retry with the clear button, and the
  // backstop cleanup deletes it either way.
  async function takeFile() {
    const jobId = pendingJobId ?? result?.jobId ?? null;
    if (jobId) {
      try {
        await api.deleteJobFile({ jobId });
      } catch {
        setError("檔案已儲存，但伺服器暫存刪除失敗，將由自動清理刪除。");
        return;
      }
      setDismissedJobId(jobId);
    }
    setPendingJobId(null);
    setResult(null);
    setSavedNotice(true);
  }

  function handleFormat(next: Format) {
    interactedRef.current = true;
    if (next === format) return;
    setFormat(next);
    clearJobState();
  }

  // Prefetch the finished file (up to 64MB; bigger files save through the
  // direct link instead of being held in memory).
  useEffect(() => {
    if (!downloadUrl || (downloadSize !== null && downloadSize > 64 * 1024 * 1024)) {
      setPreparedFile(null);
      setPrepareState("idle");
      return;
    }
    const controller = new AbortController();
    setPreparedFile(null);
    setPrepareState("loading");
    fetch(downloadUrl, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("fetch failed");
        const blob = await res.blob();
        setPreparedFile(
          new File([blob], downloadFilename ?? "download", {
            type: blob.type || "application/octet-stream",
          }),
        );
        setPrepareState("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setPrepareState("failed");
      });
    return () => controller.abort();
  }, [downloadUrl, downloadFilename, downloadSize]);

  function anchorDownload(file: File) {
    const objectUrl = URL.createObjectURL(file);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = file.name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }

  // Save synchronously inside the tap: on touch devices the system share
  // sheet (which offers saving to Files/Downloads) is the reliable path in
  // a webview; elsewhere a plain download link click works. The file is
  // already in memory, so once the user takes it the server copy is
  // deleted immediately. Cancelling the share sheet keeps the file.
  function handleSave() {
    if (!preparedFile) return;
    const touch = window.matchMedia("(pointer: coarse)").matches;
    if (touch && typeof navigator.canShare === "function" && navigator.canShare({ files: [preparedFile] })) {
      navigator
        .share({ files: [preparedFile], title: preparedFile.name })
        .then(() => takeFile())
        .catch((shareError: unknown) => {
          if (shareError instanceof Error && shareError.name === "AbortError") return;
          anchorDownload(preparedFile);
          void takeFile();
        });
    } else {
      anchorDownload(preparedFile);
      void takeFile();
    }
  }

  // Direct download (file too large to prefetch, or prefetch failed):
  // fetch the whole file into memory first, save it from there, then
  // delete the server copy immediately — no waiting period where the
  // temp file lingers, and no deleting it out from under the browser.
  async function handleDirectDownload() {
    if (!downloadUrl || preparingDirect) return;
    setPreparingDirect(true);
    setError("");
    try {
      const res = await fetch(downloadUrl);
      if (!res.ok) throw new Error("fetch failed");
      const blob = await res.blob();
      anchorDownload(
        new File([blob], downloadFilename ?? "download", {
          type: blob.type || "application/octet-stream",
        }),
      );
      await takeFile();
    } catch {
      setError("下載檔案失敗，伺服器暫存還在，請再試一次。");
    } finally {
      setPreparingDirect(false);
    }
  }

  const buttonClass =
    "rounded-lg bg-[var(--accent)] px-6 py-3 text-base font-medium text-[var(--on-accent)] transition-colors hover:enabled:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:bg-[var(--disabled)] disabled:text-[var(--dim)]";
  const inputClass =
    "min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-base text-[var(--text)] outline-none transition-colors focus:border-[var(--accent)]";
  const visibleInfo = info && info.url === url.trim() ? info : null;

  return (
    <div className="min-h-screen bg-[var(--bg)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto max-w-[640px] px-4 pt-5 pb-10 sm:px-5">
        <div className="rounded-xl bg-[var(--surface)] p-5 shadow-[0_2px_8px_rgba(0,0,0,0.08)] sm:p-6">
          {/* 輸入區 */}
          <div className="mb-4 flex gap-2">
            <input
              {...FIELDS.getInfo.url}
              type="url"
              inputMode="url"
              aria-label="影片連結"
              placeholder="貼上 YouTube / 支援網站的連結"
              value={url}
              onChange={(event) => {
                interactedRef.current = true;
                setUrl(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") handleInfo();
              }}
              className={inputClass}
            />
            <button
              type="button"
              onClick={handleInfo}
              disabled={getInfo.isPending}
              className={`${buttonClass} shrink-0`}
            >
              {getInfo.isPending ? "載入中..." : "取得資訊"}
            </button>
          </div>

          {/* 影片資訊顯示 */}
          {visibleInfo && (
            <div className="mb-4 rounded-lg bg-[var(--surface-alt)] p-4">
              <div className="flex items-start gap-3">
                {visibleInfo.thumbnailUrl && (
                  <img
                    src={visibleInfo.thumbnailUrl}
                    alt="縮圖"
                    className="h-[68px] w-[120px] shrink-0 rounded-md object-cover"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="mb-1 font-semibold break-words text-[var(--text)]">
                    {visibleInfo.title ?? "未知標題"}
                  </div>
                  <div className="text-sm text-[var(--dim)]">
                    {visibleInfo.duration ? formatDuration(visibleInfo.duration) : "未知長度"}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 格式選擇 */}
          <div className="mt-6 border-t border-[var(--border-soft)] pt-6">
            <div className="mb-3 text-base font-semibold text-[var(--text)]">選擇格式</div>
            <div className="mb-4 flex flex-wrap gap-3">
              {(
                [
                  ["video", "影片 (MP4)"],
                  ["audio", "MP3 音訊"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={format === value}
                  onClick={() => handleFormat(value)}
                  className={`min-w-[120px] flex-1 rounded-lg border-2 p-3 text-center text-base transition-colors ${
                    format === value
                      ? "border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent)]"
                      : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {format === "video" && (
              <select
                aria-label="畫質"
                value={quality}
                onChange={(event) => {
                  interactedRef.current = true;
                  setQuality(event.target.value as Quality);
                }}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 text-base text-[var(--text)]"
              >
                <option value="best">最佳畫質</option>
                <option value="1080">1080p</option>
                <option value="720">720p</option>
                <option value="480">480p</option>
                <option value="360">360p</option>
              </select>
            )}
          </div>

          {/* 下載按鈕 */}
          <button
            type="button"
            onClick={handleDownload}
            disabled={downloading || !url.trim()}
            className={`${buttonClass} mt-4 w-full`}
          >
            {downloading && (
              <span
                aria-hidden
                className="mr-2 inline-block h-4 w-4 animate-spin rounded-full border-2 border-[var(--dim)] border-t-[var(--on-accent)] align-middle motion-reduce:animate-none"
              />
            )}
            {downloading ? "下載中..." : completed ? "下載完成" : "開始下載"}
          </button>
          <p className="mt-2 text-center text-sm text-[var(--dim)]">
            儲存檔案後，伺服器上的暫存會立刻刪除。
          </p>
          {savedNotice && (
            <div className="mt-4 rounded-lg bg-[var(--accent-tint)] p-3 text-center text-base font-medium text-[var(--accent)]">
              檔案已儲存，伺服器暫存已刪除。
            </div>
          )}

          {/* 狀態顯示 */}
          {(downloading || completed) && (
            <div className="mt-4 rounded-lg bg-[var(--surface-alt)] p-4">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-[var(--text)]">狀態</span>
                <span className="font-mono text-sm text-[var(--dim)]">
                  {downloading ? "下載中" : "下載完成"}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-3">
                <span className="shrink-0 font-medium text-[var(--text)]">訊息</span>
                <span className="text-right font-mono text-sm break-all text-[var(--dim)]">
                  {downloading
                    ? jobData
                      ? `${jobData.message}（已等待 ${elapsed} 秒）`
                      : `正在下載，已等待 ${elapsed} 秒（大檔案需要較久，請勿關閉頁面）`
                    : "下載完成"}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="下載進度"
                className="mt-3 h-1.5 overflow-hidden rounded-full bg-[var(--border-soft)]"
              >
                <div
                  className={`h-full bg-[var(--accent)] transition-[width] duration-300 ${
                    downloading && !jobData ? "animate-pulse motion-reduce:animate-none" : ""
                  }`}
                  style={{
                    width: completed
                      ? "100%"
                      : jobData
                        ? `${Math.max(2, jobData.progress)}%`
                        : "33%",
                  }}
                />
              </div>
            </div>
          )}

          {/* 下載連結 */}
          {completed && downloadUrl && prepareState === "ready" && preparedFile && (
            <>
              <button
                type="button"
                onClick={handleSave}
                className="mt-4 block w-full rounded-lg bg-[var(--accent-tint)] p-3 text-center text-base font-medium text-[var(--accent)]"
              >
                {`點擊下載檔案${downloadSize ? `（${formatSize(downloadSize)}）` : ""}`}
              </button>
              <button
                type="button"
                onClick={() => {
                  // File is already in memory: save it and delete the
                  // server copy right away.
                  anchorDownload(preparedFile);
                  void takeFile();
                }}
                className="mt-2 block w-full p-1 text-center text-sm text-[var(--dim)] underline"
              >
                或點此直接下載
              </button>
            </>
          )}
          {completed && downloadUrl && prepareState === "loading" && (
            <button
              type="button"
              disabled
              className="mt-4 block w-full rounded-lg bg-[var(--accent-tint)] p-3 text-center text-base font-medium text-[var(--accent)] opacity-60"
            >
              準備檔案中...
            </button>
          )}
          {completed && downloadUrl && (prepareState === "failed" || prepareState === "idle") && (
            <button
              type="button"
              onClick={() => void handleDirectDownload()}
              disabled={preparingDirect}
              className="mt-4 block w-full rounded-lg bg-[var(--accent-tint)] p-3 text-center text-base font-medium text-[var(--accent)] disabled:opacity-60"
            >
              {preparingDirect
                ? "下載檔案中..."
                : `點擊下載檔案${downloadSize ? `（${formatSize(downloadSize)}）` : ""}`}
            </button>
          )}

          {/* 錯誤顯示 */}
          {(error || jobData?.status === "failed") && (
            <div
              role="alert"
              className="mt-4 rounded-lg border border-[var(--error-border)] bg-[var(--error-bg)] p-3 break-all text-[var(--error)]"
            >
              {error || jobData?.message}
            </div>
          )}

          {/* 清除任務狀態：恢復的任務卡住或不想等時，回到乾淨表單重試 */}
          {(pendingJobId !== null || result !== null) && (
            <button
              type="button"
              onClick={clearJobState}
              className="mt-4 block w-full p-2 text-center text-sm text-[var(--dim)] underline"
            >
              清除此任務狀態，重新開始
            </button>
          )}
        </div>
      </main>
    </div>
  );
}
