// Native host work for the yt-dlp downloader: spawning the local yt-dlp /
// ffmpeg binaries and reading the files they produce. Actions reach these
// handlers only through ctx.executePrivileged with the contracts below.
//
// Downloads do NOT run here: the daemon caps an action request at 30s
// wall-clock, so startDownload hands the job to a background agent task and
// the client polls progress. Only the quick info lookup stays synchronous,
// capped well under that budget.

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";

const HOST_YT_DLP = "/home/hatch/workspace/tools/ytvenv/bin/yt-dlp";
const PYTHON = "/usr/bin/python3";

// The privileged sandbox only sees this space's directory and system paths,
// so yt-dlp ships vendored under server/vendor (copied from the user's
// ~/workspace/tools/ytvenv) and runs on the system python3. The host
// ytvenv binary is the fallback when it is visible.
function ytDlpCommand(spaceDir: string): { cmd: string[]; env: Record<string, string> } {
  const vendorDir = join(spaceDir, "server", "vendor");
  if (existsSync(join(vendorDir, "yt_dlp"))) {
    return { cmd: [PYTHON, "-m", "yt_dlp"], env: { PYTHONPATH: vendorDir } };
  }
  return { cmd: [HOST_YT_DLP], env: {} };
}

function checkedSpaceDir(spaceDir: string): string {
  if (!/\/ts-spaces\/[a-z0-9-]+$/.test(spaceDir)) {
    throw new Error("invalid spaceDir");
  }
  return spaceDir;
}

// NOTE: contract schemas must be fully self-contained literals — the build
// extracts this block into a generated file without surrounding helpers.
export const privileged = definePrivilegedContracts({
  fetchInfo: {
    request: z.object({ url: z.string().min(1).max(2048), spaceDir: z.string().min(1) }),
    response: z.object({
      ok: z.boolean(),
      title: z.string().nullable(),
      duration: z.number().nullable(),
      thumbnailUrl: z.string().nullable(),
      error: z.string().nullable(),
    }),
    timeoutMs: 28_000,
  },
});

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}



// YouTube extraction without a JS runtime is deprecated: the n/sig
// challenges go unsolved and some formats answer HTTP 403. Node is on the
// system path, so hand it to yt-dlp when present.
function jsRuntimeArgs(): string[] {
  return existsSync("/usr/bin/node") ? ["--js-runtimes", "node:/usr/bin/node"] : [];
}

function lastErrorLine(logTail: string): string {
  const lines = logTail.split("\n").map((l) => l.trim()).filter(Boolean);
  const errorLine = [...lines].reverse().find((l) => l.startsWith("ERROR"));
  return errorLine ?? lines[lines.length - 1] ?? "未知錯誤";
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async fetchInfo({ url, spaceDir }) {
    if (!isHttpUrl(url)) {
      return { ok: false, title: null, duration: null, thumbnailUrl: null, error: "URL 必須是 http 或 https 格式" };
    }
    const { cmd, env } = ytDlpCommand(checkedSpaceDir(spaceDir));
    const proc = Bun.spawn(
      [...cmd, ...jsRuntimeArgs(), "--print", "title", "--print", "duration", "--print", "thumbnail", "--simulate", "--no-warnings", "--no-playlist", url],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, 25_000);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) {
        return {
          ok: false,
          title: null,
          duration: null,
          thumbnailUrl: null,
          error: timedOut ? "取得資訊逾時，請再試一次" : `取得資訊失敗：${lastErrorLine(stderr)}`,
        };
      }
      const lines = stdout.trim().split("\n");
      const duration = Number(lines[1]);
      return {
        ok: true,
        title: lines[0]?.trim() || null,
        duration: Number.isFinite(duration) && duration > 0 ? duration : null,
        thumbnailUrl: lines[2]?.trim() || null,
        error: null,
      };
    } finally {
      clearTimeout(timer);
    }
  }
});
