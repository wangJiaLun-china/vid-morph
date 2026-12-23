import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const PORT = 4173;
const fixturesDir = path.resolve(process.cwd(), 'test-fixtures/generated');

const MIME_MAP = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.m4s': 'video/iso.segment',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.png': 'image/png',
  '.html': 'text/html; charset=utf-8',
};

const TEST_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>VidMorph H.265 Extension Test Suite</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; margin: 24px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 18px; }
    .card { background: #1e293b; border-radius: 12px; padding: 14px; border: 1px solid #334155; }
    h3 { margin: 0 0 6px; font-size: 14px; color: #e2e8f0; }
    p { margin: 0 0 10px; font-size: 12px; color: #94a3b8; }
    video { width: 100%; aspect-ratio: 16 / 9; background: #000; border-radius: 8px; display: block; }
  </style>
</head>
<body>
  <h1>VidMorph H.265 多格式测试页（支持 HTTP 206 Range）</h1>
  <p>加载扩展后打开此页：失败或无画面的 H.265 视频将被自动接管；H.264 对照视频保持原生播放。</p>
  <div class="grid">
    <div class="card">
      <h3>1. MP4 hvc1 (faststart + AAC)</h3>
      <p>标准 MP4 hvc1 播放与 WebCodecs / WASM 切换</p>
      <video controls preload="metadata" src="/fixtures/sample_hvc1_faststart.mp4"></video>
    </div>
    <div class="card">
      <h3>2. MP4 hev1 (B帧 + moov 在尾部)</h3>
      <p>hev1 参数集注入、B 帧重排与 moov-at-end Range 跳转</p>
      <video controls preload="metadata" src="/fixtures/sample_hev1_moov_end.mp4"></video>
    </div>
    <div class="card">
      <h3>3. MP4 10-bit Main10</h3>
      <p>10-bit YUV WebGL2 R16UI 着色器渲染</p>
      <video controls preload="metadata" src="/fixtures/sample_hevc_10bit.mp4"></video>
    </div>
    <div class="card">
      <h3>4. QuickTime MOV (H.265)</h3>
      <p>.mov 容器探测与解封装播放</p>
      <video controls preload="metadata" src="/fixtures/sample_hevc.mov"></video>
    </div>
    <div class="card">
      <h3>5. Matroska MKV (H.265)</h3>
      <p>.mkv 容器 EBML 解封装与播放</p>
      <video controls preload="metadata" src="/fixtures/sample_hevc.mkv"></video>
    </div>
    <div class="card">
      <h3>6. Enhanced FLV (H.265)</h3>
      <p>.flv 容器探测与 Enhanced FLV 解封装</p>
      <video controls preload="metadata" src="/fixtures/sample_hevc.flv"></video>
    </div>
    <div class="card">
      <h3>7. MPEG-TS (H.265)</h3>
      <p>.ts PAT/PMT/PES 解封装与 SPS->hvcC 合成</p>
      <video controls preload="metadata" src="/fixtures/sample_hevc.ts"></video>
    </div>
    <div class="card">
      <h3>8. HLS TS (.m3u8 + .ts)</h3>
      <p>HLS M3U8 清单 + TS 分片播放</p>
      <video controls preload="metadata" src="/fixtures/hls_ts/index.m3u8"></video>
    </div>
    <div class="card">
      <h3>9. HLS fMP4 (.m3u8 + .m4s)</h3>
      <p>HLS M3U8 清单 + fMP4 分片播放</p>
      <video controls preload="metadata" src="/fixtures/hls_fmp4/index.m3u8"></video>
    </div>
    <div class="card">
      <h3>10. H.264 对照组 (不应被接管)</h3>
      <p>非 H.265 视频保持原生播放</p>
      <video controls preload="metadata" src="/fixtures/sample_h264_control.mp4"></video>
    </div>
  </div>
  <h2 style="margin: 28px 0 12px; font-size: 16px; color: #e2e8f0;">HEIC / HEIF 图片自动修复测试区</h2>
  <div class="grid">
    <div class="card">
      <h3>11. 单帧 HEIC (&lt;img&gt; 裂图自动修复)</h3>
      <p>Chrome 默认裂图，加载 VidMorph 后自动解码显示</p>
      <img src="/fixtures/sample_single.heic" alt="Single HEIC" style="width:100%; border-radius:8px; display:block;" />
    </div>
    <div class="card">
      <h3>12. 多瓦片 Grid HEIC (1600×1200)</h3>
      <p>多瓦片网格拼图 + 点击下方链接直接在线预览</p>
      <img src="/fixtures/sample_grid.heic" alt="Grid HEIC" style="width:100%; border-radius:8px; display:block; margin-bottom:8px;" />
      <a href="/fixtures/sample_grid.heic" style="color:#93c5fd; font-size:12px;">直接打开 sample_grid.heic 预览</a>
    </div>
    <div class="card">
      <h3>13. PNG 对照组 (不经插件改写)</h3>
      <p>原生支持格式保持正常加载</p>
      <img src="/fixtures/sample_control.png" alt="Control PNG" style="width:100%; border-radius:8px; display:block;" />
    </div>
    <div class="card">
      <h3>14. 伪装成 .jpg 的 HEIC (Content-Type: image/jpeg)</h3>
      <p>扩展名为 .jpg 但文件头是 ftyp/heic，裂图后按魔数自动识别并修复</p>
      <img src="/fixtures/disguised_heic.jpg" alt="Disguised HEIC as JPG" style="width:100%; border-radius:8px; display:block;" />
    </div>
  </div>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');

  if (urlPath === '/' || urlPath === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(TEST_PAGE_HTML);
    return;
  }

  if (urlPath === '/fixtures/disguised_heic.jpg') {
    const filePath = path.resolve(fixturesDir, 'sample_single.heic');
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Fixture not found. Run npm run test:fixtures first.');
      return;
    }
    const stat = fs.statSync(filePath);
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(stat.size),
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  if (urlPath.startsWith('/fixtures/')) {
    const relPath = urlPath.slice('/fixtures/'.length);
    const filePath = path.resolve(fixturesDir, relPath);
    if (!filePath.startsWith(fixturesDir + path.sep) || !fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Fixture not found. Run npm run test:fixtures first.');
      return;
    }

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not a file');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_MAP[ext] || 'application/octet-stream';
    const range = req.headers.range;

    if (range) {
      const match = /bytes=(\d+)-(\d*)/.exec(range);
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (start >= stat.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(stat.size),
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`VidMorph test server running at http://localhost:${PORT}/`);
});
