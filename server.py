#!/usr/bin/env python3
"""yt-dlp 下載器網頁 App - 使用 Python 標準函式庫僅實作"""

import json
import mimetypes
import os
import re
import shutil
import subprocess
import threading
import sys
import time
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import parse_qs, quote, urlparse

# 工具路徑：可用環境變數覆寫，否則從 PATH 尋找；缺了就自動 pip 安裝備援
def _pip_install(pkg):
    subprocess.check_call([sys.executable, '-m', 'pip', 'install', '--quiet', '--break-system-packages', pkg])

def _find_yt_dlp():
    p = os.environ.get('YT_DLP_PATH') or shutil.which('yt-dlp')
    if p:
        return [p]
    try:
        import yt_dlp  # noqa
    except ImportError:
        _pip_install('yt-dlp')
    return [sys.executable, '-m', 'yt_dlp']

def _find_ffmpeg():
    p = os.environ.get('FFMPEG_PATH') or shutil.which('ffmpeg')
    if p:
        return p
    try:
        import imageio_ffmpeg
    except ImportError:
        _pip_install('imageio-ffmpeg')
        import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()

YT_DLP_CMD = _find_yt_dlp()
FFMPEG = _find_ffmpeg()
def _find_node():
    p = os.environ.get('NODE_PATH') or shutil.which('node') or shutil.which('nodejs')
    if p:
        return p
    try:
        from nodejs import node as _node_pkg
        return str(_node_pkg.path)
    except Exception:
        try:
            _pip_install('nodejs-bin')
            from nodejs import node as _node_pkg
            return str(_node_pkg.path)
        except Exception:
            return None  # 沒 node 只是 YouTube 挑戰可能 403，不擋啟動

NODE = _find_node()


def common_args():
    """所有 yt-dlp 呼叫共用的參數。

    帶上 Node.js runtime 讓 yt-dlp 能解 YouTube 的 JS 驗證挑戰，
    這是避免 HTTP 403 的關鍵。
    """
    args = []
    if NODE:
        args += ['--js-runtimes', f'node:{NODE}']
    if FFMPEG:
        args += ['--ffmpeg-location', FFMPEG]
    return args

DOWNLOADS_DIR = os.path.join(os.path.dirname(__file__), 'downloads')

# 確保下載目錄存在
os.makedirs(DOWNLOADS_DIR, exist_ok=True)

# 隱私清理：上傳/產出檔案超過 15 分鐘自動刪除
def _cleanup_old_files(dirs, max_age=900):
    while True:
        time.sleep(60)
        now = time.time()
        for d in dirs:
            try:
                for name in os.listdir(d):
                    p = os.path.join(d, name)
                    try:
                        if os.path.isfile(p) and now - os.path.getmtime(p) > max_age:
                            os.remove(p)
                    except OSError:
                        pass
            except OSError:
                pass

threading.Thread(target=_cleanup_old_files, args=([DOWNLOADS_DIR],), daemon=True).start()

# 作業狀態儲存（ thread-safe )
jobs = {}
jobs_lock = threading.Lock()


def sanitize_filename(filename):
    """清理檔名，避免路徑穿越"""
    # 移除路徑分隔符和不良字元
    filename = os.path.basename(filename)
    filename = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', filename)
    # 限制長度
    return filename[:200] if len(filename) > 200 else filename


def is_valid_url(url):
    """檢查是否為 http/https URL"""
    parsed = urlparse(url)
    return parsed.scheme in ('http', 'https') and parsed.netloc


class YTDLPHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        """簡化日誌輸出"""
        print(f"[{self.log_date_time_string()}] {format % args}")

    def send_json_response(self, data, status=200):
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.end_headers()
        self.wfile.write(json.dumps(data, ensure_ascii=False).encode('utf-8'))

    def send_error_response(self, message, status=400):
        self.send_json_response({'error': message}, status)

    def send_file_response(self, filepath, download_name=None):
        """發送檔案下載回應"""
        if not os.path.exists(filepath):
            self.send_error_response('檔案不存在', 404)
            return

        filename = download_name or os.path.basename(filepath)
        content_type = mimetypes.guess_type(filepath)[0] or 'application/octet-stream'
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header(
            'Content-Disposition',
            f"attachment; filename*=UTF-8''{quote(filename)}",
        )
        self.send_header('Content-Length', os.path.getsize(filepath))
        self.end_headers()

        with open(filepath, 'rb') as f:
            while chunk := f.read(8192):
                self.wfile.write(chunk)

    def do_GET(self):
        """處理 GET 請求"""
        parsed_path = urlparse(self.path)
        path = parsed_path.path

        if path.startswith('/api/job/'):
            job_id = path[len('/api/job/'):]
            self.handle_get_job(job_id)
        elif path.startswith('/api/file/'):
            file_id = path[len('/api/file/'):]
            self.handle_get_file(file_id)
        elif path == '/' or path == '/index.html':
            self.handle_index()
        else:
            self.send_error_response('找不到此路由', 404)

    def do_POST(self):
        """處理 POST 請求"""
        parsed_path = urlparse(self.path)
        path = parsed_path.path

        if path == '/api/info':
            self.handle_info()
        elif path == '/api/download':
            self.handle_download()
        else:
            self.send_error_response('找不到此路由', 404)

    def handle_index(self):
        """提供 index.html 首頁"""
        index_path = os.path.join(os.path.dirname(__file__), 'index.html')
        if os.path.exists(index_path):
            with open(index_path, 'r', encoding='utf-8') as f:
                content = f.read()
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.end_headers()
            self.wfile.write(content.encode('utf-8'))
        else:
            self.send_error_response('找不到 index.html', 404)

    def handle_info(self):
        """處理 /api/info - 取得影片資訊"""
        content_length = int(self.headers.get('Content-Length', 0))
        body = self.rfile.read(content_length).decode('utf-8')

        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self.send_error_response('無效的 JSON 格式')
            return

        url = data.get('url')
        if not url:
            self.send_error_response('缺少 url 參數')
            return

        if not is_valid_url(url):
            self.send_error_response('URL 必須是 http 或 https 格式')
            return

        # 使用 yt-dlp --simulate取得資訊
        cmd = [
            *YT_DLP_CMD, *common_args(), '--print', 'title',
            '--print', 'duration',
            '--print', 'thumbnail',
            '--simulate', '--no-warnings', url
        ]

        try:
            result = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=30
            )

            if result.returncode != 0:
                error_msg = result.stderr.strip() or '無法取得影片資訊'
                self.send_error_response(f'下載失敗：{error_msg}')
                return

            lines = result.stdout.strip().split('\n')
            title = lines[0] if len(lines) > 0 else ''
            duration = lines[1] if len(lines) > 1 else ''
            thumbnail = lines[2] if len(lines) > 2 else ''

            self.send_json_response({
                'title': title,
                'duration': duration,
                'thumbnail': thumbnail
            })

        except subprocess.TimeoutExpired:
            self.send_error_response('取得資訊超時')
        except Exception as e:
            self.send_error_response(f'錯誤：{str(e)}')

    def handle_download(self):
        """處理 /api/download - 開始下載"""
        content_length = int(self.headers.get('Content-Length', 0))
        body = self.rfile.read(content_length).decode('utf-8')

        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self.send_error_response('無效的 JSON 格式')
            return

        url = data.get('url')
        output_format = data.get('format', 'video')  # video 或 audio
        quality = data.get('quality', 'best')  # best, 1080, 720, 480, etc.
        title = sanitize_filename(data.get('title') or 'download')

        if not url:
            self.send_error_response('缺少 url 參數')
            return

        if not is_valid_url(url):
            self.send_error_response('URL 必須是 http 或 https 格式')
            return

        if output_format not in ('video', 'audio'):
            self.send_error_response('格式必須是 video 或 audio')
            return

        # 建立作業 ID
        job_id = str(int(time.time() * 1000))
        filepath = os.path.join(DOWNLOADS_DIR, f'{job_id}.mp4')
        if output_format == 'audio':
            filepath = os.path.join(DOWNLOADS_DIR, f'{job_id}.mp3')

        # 先建立作業狀態，避免前端 poll 到 unknown
        with jobs_lock:
            jobs[job_id] = {
                'status': 'downloading',
                'progress': 0,
                'message': '正在準備下載...'
            }

        # 回傳 job id
        ext = 'mp3' if output_format == 'audio' else 'mp4'
        download_name = f'{title}.{ext}'
        self.send_json_response({'job_id': job_id, 'filename': download_name})

        # 背景執行下載
        def run_once(cmd):
            """執行一次 yt-dlp，串流解析進度；回傳 (returncode, 輸出尾段)。"""
            process = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
            )
            tail = []
            try:
                for line in process.stdout:
                    tail.append(line.rstrip())
                    tail = tail[-20:]
                    match = re.search(r'\[download\]\s+([0-9.]+)%', line)
                    if match:
                        with jobs_lock:
                            if job_id in jobs:
                                jobs[job_id]['progress'] = float(match.group(1))
                                jobs[job_id]['message'] = '下載中...'
                process.wait(timeout=600)
            except subprocess.TimeoutExpired:
                process.kill()
                raise
            return process.returncode, '\n'.join(tail)

        def download_task():
            attempts = [
                self.build_download_command(url, output_format, quality, filepath),
                self.build_download_command(url, output_format, quality, filepath, fallback=True),
            ]
            try:
                returncode, output = 1, ''
                for i, cmd in enumerate(attempts):
                    returncode, output = run_once(cmd)
                    if returncode == 0:
                        break
                    # 只有 403 類錯誤才換格式重試（MP3 改抓 m4a、影片改抓單檔 MP4）
                    if '403' not in output or i == len(attempts) - 1:
                        break
                    with jobs_lock:
                        jobs[job_id]['message'] = '遇到 403，換格式重試中...'
                with jobs_lock:
                    if returncode == 0 and os.path.exists(filepath):
                        jobs[job_id] = {
                            'status': 'completed',
                            'progress': 100,
                            'message': '下載完成',
                            'filename': download_name,
                        }
                    else:
                        jobs[job_id] = {
                            'status': 'failed',
                            'progress': 0,
                            'message': f'下載失敗：{output.strip().splitlines()[-1] if output.strip() else "未知錯誤"}',
                        }
            except subprocess.TimeoutExpired:
                with jobs_lock:
                    jobs[job_id] = {'status': 'failed', 'progress': 0, 'message': '下載超時'}
            except Exception as e:
                with jobs_lock:
                    jobs[job_id] = {'status': 'failed', 'progress': 0, 'message': f'錯誤：{e}'}

        thread = threading.Thread(target=download_task)
        thread.daemon = True
        thread.start()

    def build_download_command(self, url, output_format, quality, filepath, fallback=False):
        """建構 yt-dlp 下載指令"""
        cmd = [ *YT_DLP_CMD, *common_args(), '--newline']

        # 設定輸出檔案
        cmd.extend(['-o', filepath])

        # 設定畫質
        if output_format == 'video':
            if fallback:
                # 單檔 MP4，不需合併，403 時的退路
                cmd.extend(['-f', 'best[ext=mp4]/best'])
            elif quality == 'best':
                cmd.extend(['-f', 'bestvideo+bestaudio/best'])
            elif quality in ('1080', '720', '480', '360', '240', '144'):
                cmd.extend(['-f', f'bestvideo[height<={quality}]+bestaudio/best[height<={quality}]'])
            else:
                cmd.extend(['-f', 'best'])

            # 使用 ffmpeg 合併
            cmd.extend(['--merge-output-format', 'mp4'])
        else:  # audio
            cmd.extend(['-f', 'bestaudio[ext=m4a]/bestaudio' if fallback else 'bestaudio'])
            cmd.extend(['-x', '--audio-format', 'mp3'])
            cmd.extend(['--postprocessor-args', '-b:a 128k'])

        # 語音字幕等
        cmd.extend(['--no-warnings', '--no-playlist', url])

        return cmd

    def handle_get_job(self, job_id):
        """取得作業狀態"""
        with jobs_lock:
            job = jobs.get(job_id, {
                'status': 'unknown',
                'progress': 0,
                'message': '找不到此作業'
            })
        self.send_json_response(job)

    def handle_get_file(self, file_id):
        """下載完成的檔案"""
        # 防止路徑穿越
        file_id = os.path.basename(file_id)
        filepath = os.path.join(DOWNLOADS_DIR, f'{file_id}.mp4')

        # 如果是 mp3 檔案
        if not os.path.exists(filepath):
            filepath = os.path.join(DOWNLOADS_DIR, f'{file_id}.mp3')

        if not os.path.exists(filepath):
            self.send_error_response('檔案不存在', 404)
            return

        with jobs_lock:
            download_name = jobs.get(file_id, {}).get('filename')
        self.send_file_response(filepath, download_name)


def main():
    host = os.environ.get('HOST', '127.0.0.1')
    port = int(os.environ.get('PORT', '8765'))
    server_address = (host, port)
    httpd = HTTPServer(server_address, YTDLPHandler)
    print('yt-dlp 下載器服務器已啟動')
    print(f'網址: http://{host}:{port}/')
    print('API 文件: POST /api/info, POST /api/download, GET /api/job/<id>, GET /api/file/<id>')
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print('\n服務器已停止')
        httpd.server_close()


if __name__ == '__main__':
    main()
