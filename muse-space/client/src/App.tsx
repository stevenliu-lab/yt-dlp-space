// yt-dlp 下載器 — faithful port of ~/workspace/yt-dlp-space/index.html:
// 貼連結 → 取得資訊 → 選格式與畫質 → 下載進度 → 下載檔案。

import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Info = ApiResponse<typeof api, "getInfo">;
type DownloadResult = ApiResponse<typeof api, "startDownload">;
type Format = "video" | "audio";
type Quality = "best" | "1080" | "720" | "480" | "360";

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
  const [url, setUrl] = useState("");
  const [info, setInfo] = useState<Info | null>(null);
  const [format, setFormat] = useState<Format>("video");
  const [quality, setQuality] = useState<Quality>("best");
  const [result, setResult] = useState<DownloadResult | null>(null);
  const [pendingJobId, setPendingJobId] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  // The finished file, fetched as soon as the download completes so the
  // save tap can act synchronously inside the user gesture. Fetching on
  // tap and clicking a download link afterwards loses the gesture on
  // mobile webviews, which then just open a media player instead of
  // saving the file.
  const [preparedFile, setPreparedFile] = useState<File | null>(null);
  const [prepareState, setPrepareState] = useState<"idle" | "loading" | "ready" | "failed">("idle");

  const getInfo = useMutation({
    mutationFn: (value: string) => api.getInfo({ url: value }),
    onSuccess: (data) => {
      if (data.ok) {
        setInfo(data);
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
      api.startDownload({ url: url.trim(), format, quality, title: info?.title ?? null }),
    onSuccess: (data) => {
      if (data.ok && data.pending && data.jobId) {
        setPendingJobId(data.jobId);
        setError("");
      } else if (data.ok) {
        setResult(data);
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
    // Poll the background job until it reaches a terminal state.
    refetchInterval: (query) =>
      query.state.data?.status === "completed" || query.state.data?.status === "failed" ? false : 3000,
  });
  const jobData = pendingJobId !== null ? job.data : undefined;
  const downloading =
    startDownload.isPending || (pendingJobId !== null && jobData?.status !== "completed" && jobData?.status !== "failed");
  const completed = result?.ok === true || jobData?.status === "completed";
  const downloadUrl = result?.downloadUrl ?? jobData?.downloadUrl ?? null;
  const downloadFilename = result?.filename ?? jobData?.filename ?? null;
  const downloadSize = result?.fileSize ?? jobData?.fileSize ?? null;
  useEffect(() => {
    if (!downloading) return;
    setElapsed(0);
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [downloading]);

  function handleInfo() {
    if (!url.trim()) {
      setError("請輸入網址");
      return;
    }
    setError("");
    getInfo.mutate(url.trim());
  }

  function handleDownload() {
    if (!url.trim()) {
      setError("請輸入網址");
      return;
    }
    setError("");
    setResult(null);
    setPendingJobId(null);
    startDownload.mutate();
  }

  function handleFormat(next: Format) {
    setFormat(next);
    setResult(null);
    setPendingJobId(null);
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
  // a webview; elsewhere a plain download link click works.
  function handleSave() {
    if (!preparedFile) return;
    const touch = window.matchMedia("(pointer: coarse)").matches;
    if (touch && typeof navigator.canShare === "function" && navigator.canShare({ files: [preparedFile] })) {
      navigator.share({ files: [preparedFile], title: preparedFile.name }).catch((shareError: unknown) => {
        if (shareError instanceof Error && shareError.name === "AbortError") return;
        anchorDownload(preparedFile);
      });
    } else {
      anchorDownload(preparedFile);
    }
  }

  const buttonClass =
    "rounded-lg bg-[var(--accent)] px-6 py-3 text-base font-medium text-[var(--on-accent)] transition-colors hover:enabled:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:bg-[var(--disabled)] disabled:text-[var(--dim)]";
  const inputClass =
    "min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-base text-[var(--text)] outline-none transition-colors focus:border-[var(--accent)]";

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
              onChange={(event) => setUrl(event.target.value)}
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
          {info?.ok && (
            <div className="mb-4 rounded-lg bg-[var(--surface-alt)] p-4">
              <div className="flex items-start gap-3">
                {info.thumbnailUrl && (
                  <img
                    src={info.thumbnailUrl}
                    alt="縮圖"
                    className="h-[68px] w-[120px] shrink-0 rounded-md object-cover"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="mb-1 font-semibold break-words text-[var(--text)]">
                    {info.title ?? "未知標題"}
                  </div>
                  <div className="text-sm text-[var(--dim)]">
                    {info.duration ? formatDuration(info.duration) : "未知長度"}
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
                onChange={(event) => setQuality(event.target.value as Quality)}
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
            下載完成的檔案會在 15 分鐘後自動刪除，請及時儲存。
          </p>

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
              <a
                href={downloadUrl}
                download={downloadFilename ?? undefined}
                className="mt-2 block text-center text-sm text-[var(--dim)] underline"
              >
                或點此直接下載
              </a>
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
            <a
              href={downloadUrl}
              download={downloadFilename ?? undefined}
              className="mt-4 block w-full rounded-lg bg-[var(--accent-tint)] p-3 text-center text-base font-medium text-[var(--accent)]"
            >
              {`點擊下載檔案${downloadSize ? `（${formatSize(downloadSize)}）` : ""}`}
            </a>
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
        </div>
      </main>
    </div>
  );
}
