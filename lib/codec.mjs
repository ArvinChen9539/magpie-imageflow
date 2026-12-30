import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const python = process.platform === 'win32' ? 'python' : 'python3';
const worker = fileURLToPath(new URL('./resize.py', import.meta.url));
const supported = new Set(['image/png', 'image/jpeg', 'image/webp']);
const maxJobs = 16;
const maxImageBytes = 12 * 1024 * 1024;
const maxBatchBytes = 24 * 1024 * 1024;

function byteLength(data) {
  if (typeof data !== 'string' || !data.length || data.length % 4 !== 0) return 0;
  if (data.length > maxImageBytes * 4 / 3) return 0;
  const padding = data.endsWith('==') ? 2 : Number(data.endsWith('='));
  return data.length / 4 * 3 - padding;
}

function prepare(jobs) {
  const queue = [];
  let remaining = maxBatchBytes;
  for (let index = 0; index < Math.min(jobs.length, maxJobs); index++) {
    const { data, mime, width = 1280, quality = 80, lossless = false } = jobs[index] ?? {};
    if (!supported.has(mime) || typeof lossless !== 'boolean') continue;
    if (!Number.isSafeInteger(width) || width < 1 || width > 16383) continue;
    if (!Number.isInteger(quality) || quality < 1 || quality > 100) continue;
    const bytes = byteLength(data);
    if (!bytes || bytes > remaining) continue;
    remaining -= bytes;
    if (/[^A-Za-z0-9+/=]/.test(data)) continue;
    queue.push({ index, bytes, job: { data, mime, width, quality, lossless } });
  }
  return queue;
}

export async function resizeBatch(jobs, { signal, timeoutMs = 3000 } = {}) {
  if (!Array.isArray(jobs)) return [];
  const results = Array(jobs.length).fill(null);
  if (signal?.aborted || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return results;
  const deadline = performance.now() + Math.min(timeoutMs, 2147483647);
  const queue = prepare(jobs);
  if (!queue.length || performance.now() >= deadline || signal?.aborted) return results;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(python, ['-I', '-B', worker], {
        env: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(path|systemroot|windir|temp|tmp|lang|home|userprofile|localappdata|appdata)$/i.test(name))),
        shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      resolve(results);
      return;
    }

    let finished = false;
    let position = 0;
    const chunks = [];
    let received = 0;
    const timer = setTimeout(stop, Math.max(1, deadline - performance.now()));

    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(results);
    }

    function stop() {
      if (finished) return;
      finish();
      child.stdin?.destroy();
      child.stdout?.destroy();
      if (child.exitCode === null) child.kill('SIGKILL');
    }

    function sendNext() {
      if (performance.now() >= deadline) return stop();
      const line = JSON.stringify(queue[position].job) + '\n';
      if (position === queue.length - 1) child.stdin.end(line);
      else child.stdin.write(line);
    }

    child.on('error', stop);
    child.once('close', finish);
    if (!child.stdin || !child.stdout) return stop();
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    child.stdout.on('data', (chunk) => {
      if (finished || position >= queue.length || performance.now() >= deadline) return stop();
      const { job, bytes, index } = queue[position];
      received += chunk.length;
      if (received > job.data.length + 128) return stop();
      chunks.push(chunk);
      if (chunk.at(-1) !== 10) return;
      try {
        const output = JSON.parse(Buffer.concat(chunks, received).toString('ascii'));
        const size = byteLength(output?.data);
        if (size && size < bytes && supported.has(output.mime)) {
          results[index] = { data: output.data, mime: output.mime };
        }
      } catch {
        return stop();
      }
      chunks.length = 0;
      received = 0;
      position++;
      if (position < queue.length) sendNext();
    });
    signal?.addEventListener('abort', stop, { once: true });
    sendNext();
  });
}
