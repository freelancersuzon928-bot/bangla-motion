// Bangla cartoon story video renderer (skill-based, multi-project)
// usage: node render.js <project-name>   e.g. node render.js golpo-sample
// Requires: Node.js 18+, ffmpeg and ffprobe on PATH, Playwright (npm install)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const ROOT = __dirname;

function probeSeconds(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return parseFloat(out.toString().trim());
}

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: 'inherit' });
}

function wordCount(s) {
  return String(s || '').trim().split(/\s+/).filter(Boolean).length;
}

async function main() {
  const projectName = process.argv[2] || process.env.PROJECT;
  if (!projectName) throw new Error('Project name missing. Usage: node render.js <project-name>');

  const projectDir = path.join(ROOT, 'projects', projectName);
  const scenesFile = path.join(projectDir, 'scenes.json');
  if (!fs.existsSync(scenesFile)) throw new Error('Project not found: projects/' + projectName + '/scenes.json');

  const OUT = path.join(ROOT, 'out', projectName);
  const FRAMES = path.join(OUT, 'frames');

  const cfg = JSON.parse(fs.readFileSync(scenesFile, 'utf8'));
  const W = cfg.width || 1080;
  const H = cfg.height || 1920;
  const FPS = cfg.fps || 30;
  const PAD = cfg.padSec ?? 0.6;

  // সময়সূচি: প্রতিটি দৃশ্য = তার ভয়েসের দৈর্ঘ্য + একটু বিরতি
  let cursor = 0;
  const scenes = cfg.scenes.map((s, i) => {
    let dur;
    let audioPath = null;
    const id = s.id || ('s' + (i + 1));

    // সতর্কতা: নিয়ম (skill অনুযায়ী)
    if (wordCount(s.label || s.caption) > 6) console.warn('WARNING ' + id + ': label is over 6 words');
    (s.bubbles || []).forEach(b => {
      if (wordCount(b.text) > 12) console.warn('WARNING ' + id + ': bubble over 12 words -> ' + b.text);
    });
    const ids = (s.characters || []).map(c => c.id);
    (s.bubbles || []).forEach(b => {
      if (!ids.includes(b.speaker)) console.warn('WARNING ' + id + ': speaker not in characters -> ' + b.speaker);
    });

    if (s.audio) {
      const p = path.join(projectDir, s.audio);
      if (fs.existsSync(p)) {
        audioPath = p;
        dur = probeSeconds(p) + PAD;
      } else {
        console.warn('WARNING: audio not found, using fallback duration:', s.audio);
      }
    }
    if (dur === undefined) {
      if (!s.duration) throw new Error('Scene ' + id + ' has no audio and no duration');
      dur = s.duration;
    }
    const scene = { ...s, id, start: cursor, dur, audioPath };
    cursor += dur;
    return scene;
  });

  const TOTAL = cursor + 1.0;
  const frameCount = Math.ceil(TOTAL * FPS);
  console.log('Project:', projectName, '| Scenes:', scenes.length, '| Total:', TOTAL.toFixed(1), 's | Frames:', frameCount);

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(FRAMES, { recursive: true });

  // ১) ফ্রেম আঁকা (Playwright)
  const payload = scenes.map(({ audioPath, ...rest }) => rest);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  await page.goto('file://' + path.join(ROOT, 'template.html'));
  await page.evaluate(([list, total]) => window.setScenes(list, total), [payload, TOTAL]);

  for (let f = 0; f < frameCount; f++) {
    const t = f / FPS;
    await page.evaluate(sec => window.seek(sec), t);
    const file = path.join(FRAMES, String(f).padStart(6, '0') + '.jpg');
    await page.screenshot({ path: file, type: 'jpeg', quality: 92 });
    if (f % 150 === 0) console.log('frame', f, '/', frameCount);
  }
  await browser.close();

  // ২) ফ্রেম থেকে ভিডিও (ffmpeg)
  const videoPath = path.join(OUT, 'video.mp4');
  run('ffmpeg', ['-y', '-framerate', String(FPS), '-i', path.join(FRAMES, '%06d.jpg'),
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-preset', 'medium', '-r', String(FPS), videoPath]);

  // ৩) ভয়েস মেশানো, প্রতিটি দৃশ্যের শুরুতে ঠিক জায়গায়
  const withAudio = scenes.filter(s => s.audioPath);
  const finalPath = path.join(OUT, 'final.mp4');
  if (withAudio.length === 0) {
    fs.copyFileSync(videoPath, finalPath);
  } else {
    const args = ['-y'];
    withAudio.forEach(s => args.push('-i', s.audioPath));
    const parts = withAudio.map((s, k) => {
      const ms = Math.round(s.start * 1000);
      return '[' + k + ':a]adelay=' + ms + '|' + ms + ',aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a' + k + ']';
    });
    const labels = withAudio.map((_, k) => '[a' + k + ']').join('');
    const filter = parts.join(';') + ';' + labels + 'amix=inputs=' + withAudio.length + ':normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[out]';
    const mixPath = path.join(OUT, 'voice.m4a');
    args.push('-filter_complex', filter, '-map', '[out]', '-c:a', 'aac', '-b:a', '192k', mixPath);
    run('ffmpeg', args);

    run('ffmpeg', ['-y', '-i', videoPath, '-i', mixPath, '-map', '0:v', '-map', '1:a',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', finalPath]);
  }

  console.log('Done:', finalPath);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
