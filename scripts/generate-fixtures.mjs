import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const outDir = path.resolve(process.cwd(), 'test-fixtures/generated');
fs.mkdirSync(outDir, { recursive: true });

function runFfmpeg(args, outRelPath) {
  const outPath = path.join(outDir, outRelPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', ...args, outPath],
    { stdio: 'inherit' },
  );
  const stat = fs.statSync(outPath);
  if (stat.size === 0) {
    throw new Error(`Generated empty fixture: ${outRelPath}`);
  }
  console.log(`Generated ${outRelPath} (${stat.size} bytes)`);
}

// 1. 8-bit HEVC hvc1 faststart + AAC audio
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2',
    '-c:v', 'libx265', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart',
  ],
  'sample_hvc1_faststart.mp4',
);

// 2. 8-bit HEVC hev1 with B-frames + moov at end (no faststart)
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=44100:duration=2',
    '-c:v', 'libx265', '-tag:v', 'hev1', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error:bframes=3:b-adapt=0',
    '-c:a', 'aac', '-b:a', '96k',
  ],
  'sample_hev1_moov_end.mp4',
);

// 3. 10-bit Main10 HEVC hvc1 + AAC audio
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100:duration=1.5',
    '-c:v', 'libx265', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p10le',
    '-x265-params', 'log-level=error',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart',
  ],
  'sample_hevc_10bit.mp4',
);

// 4. QuickTime MOV container with H.265
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=1.5',
    '-c:v', 'libx265', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error',
    '-c:a', 'aac', '-b:a', '96k',
  ],
  'sample_hevc.mov',
);

// 5. H.264 control sample (must NOT be misidentified as HEVC)
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart',
  ],
  'sample_h264_control.mp4',
);

// 6. Matroska MKV (H.265 + AAC)
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.5',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error',
    '-c:a', 'aac', '-b:a', '96k',
    '-f', 'matroska',
  ],
  'sample_hevc.mkv',
);

// 7. Enhanced FLV (H.265 + AAC)
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.5',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error',
    '-c:a', 'aac', '-b:a', '96k',
    '-f', 'flv',
  ],
  'sample_hevc.flv',
);

// 8. MPEG-TS (H.265 + ADTS AAC)
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.5',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error:keyint=24:min-keyint=24',
    '-c:a', 'aac', '-b:a', '96k',
    '-f', 'mpegts',
  ],
  'sample_hevc.ts',
);

// 9. HLS MPEG-TS VOD
const hlsTsDir = path.join(outDir, 'hls_ts');
fs.rmSync(hlsTsDir, { recursive: true, force: true });
fs.mkdirSync(hlsTsDir, { recursive: true });
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error:keyint=24:min-keyint=24',
    '-c:a', 'aac', '-b:a', '96k',
    '-f', 'hls',
    '-hls_time', '1',
    '-hls_playlist_type', 'vod',
    '-hls_segment_filename', path.join(hlsTsDir, 'seg_%03d.ts'),
  ],
  'hls_ts/index.m3u8',
);

// 10. HLS fMP4 VOD
const hlsFmp4Dir = path.join(outDir, 'hls_fmp4');
fs.rmSync(hlsFmp4Dir, { recursive: true, force: true });
fs.mkdirSync(hlsFmp4Dir, { recursive: true });
runFfmpeg(
  [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=44100:duration=2',
    '-c:v', 'libx265', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error:keyint=24:min-keyint=24',
    '-c:a', 'aac', '-b:a', '96k',
    '-f', 'hls',
    '-hls_time', '1',
    '-hls_playlist_type', 'vod',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_segment_filename', path.join(hlsFmp4Dir, 'seg_%03d.m4s'),
  ],
  'hls_fmp4/index.m3u8',
);

// 11. HEIC image fixtures (single-tile, multi-tile grid, rotated, and PNG control)
function runSipsHeic(srcPngRel, outHeicRel, extraArgs = []) {
  const srcPath = path.join(outDir, srcPngRel);
  const outPath = path.join(outDir, outHeicRel);
  execFileSync(
    '/usr/bin/sips',
    ['-s', 'format', 'heic', ...extraArgs, srcPath, '--out', outPath],
    { stdio: 'pipe' },
  );
  const stat = fs.statSync(outPath);
  if (stat.size === 0) {
    throw new Error(`Generated empty HEIC fixture: ${outHeicRel}`);
  }
  console.log(`Generated ${outHeicRel} (${stat.size} bytes)`);
}

runFfmpeg(
  ['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=1:duration=1', '-frames:v', '1'],
  'sample_control.png',
);
runFfmpeg(
  ['-f', 'lavfi', '-i', 'testsrc2=size=1600x1200:rate=1:duration=1', '-frames:v', '1'],
  '_tmp_grid_src.png',
);

runSipsHeic('sample_control.png', 'sample_single.heic');
runSipsHeic('_tmp_grid_src.png', 'sample_grid.heic');
runSipsHeic('sample_control.png', 'sample_rotated.heic', ['-r', '90']);
fs.rmSync(path.join(outDir, '_tmp_grid_src.png'), { force: true });
