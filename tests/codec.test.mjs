import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { resizeBatch } from '../lib/codec.mjs';

function pillow(script, input) {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const output = execFileSync(python, ['-I', '-B', '-c', script], {
    input: JSON.stringify(input), encoding: 'utf8', windowsHide: true,
    timeout: 10000, maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(output);
}

const images = pillow(`
import base64, json, random, struct, zlib
from io import BytesIO
from PIL import Image

def pack(image, kind, **options):
    buffer = BytesIO()
    image.save(buffer, kind, **options)
    return base64.b64encode(buffer.getvalue()).decode('ascii')

transparent = Image.new('RGBA', (400, 200), (38, 91, 177, 0))
transparent.paste((240, 80, 60, 127), (200, 0, 400, 200))
png = pack(transparent, 'PNG', compress_level=0)
portrait = Image.new('RGB', (200, 400), 'red')
portrait.paste('blue', (0, 200, 200, 400))
rotation = Image.Exif()
rotation[274] = 6
noise = Image.frombytes('RGB', (512, 384), random.Random(42).randbytes(512 * 384 * 3))
frames = [Image.new('RGBA', transparent.size, 'yellow')]
bomb = bytearray(base64.b64decode(png))
bomb[16:24] = struct.pack('>II', 8000, 8000)
bomb[29:33] = struct.pack('>I', zlib.crc32(bomb[12:29]))
print(json.dumps({
    'png': png,
    'jpeg': pack(portrait, 'JPEG', quality=98, exif=rotation),
    'webp': pack(noise, 'WEBP', lossless=True),
    'lossy': pack(noise, 'WEBP', quality=95),
    'alpha': pack(transparent, 'WEBP', lossless=True, exact=True, xmp=b' ' * 4096),
    'tiny': pack(Image.new('RGB', (1, 1)), 'PNG', optimize=True),
    'apng': pack(transparent, 'PNG', save_all=True, append_images=frames),
    'animated': pack(transparent, 'WEBP', save_all=True, append_images=frames),
    'bomb': base64.b64encode(bomb).decode('ascii'),
}))
`);

function inspect(outputs) {
  return pillow(`
import base64, hashlib, json, sys
from io import BytesIO
from PIL import Image, ImageOps

results = []
for item in json.load(sys.stdin):
    with Image.open(BytesIO(base64.b64decode(item['data'], validate=True))) as image:
        pixels = ImageOps.exif_transpose(image).convert('RGBA')
        width, height = pixels.size
        results.append({
            'mime': image.get_format_mimetype(),
            'size': pixels.size,
            'orientation': image.getexif().get(274, 1),
            'left': pixels.getpixel((width // 4, height // 2)),
            'right': pixels.getpixel((3 * width // 4, height // 2)),
            'hash': hashlib.sha256(pixels.tobytes()).hexdigest(),
        })
print(json.dumps(results))
`, outputs);
}

const png = { data: images.png, mime: 'image/png', width: 100, quality: 80, lossless: false };
const jpeg = { ...png, data: images.jpeg, mime: 'image/jpeg' };
const webp = { ...png, data: images.webp, mime: 'image/webp', width: 480 };

test('one batch preserves order, alpha, EXIF orientation and output MIME', async () => {
  const jobs = [png, jpeg, webp];
  const outputs = await resizeBatch(jobs);
  assert.equal(outputs.length, jobs.length);
  for (const [index, output] of outputs.entries()) {
    assert.ok(output, jobs[index].mime);
    const bytes = Buffer.from(output.data, 'base64');
    assert.equal(bytes.toString('base64'), output.data);
    assert.ok(bytes.length < Buffer.from(jobs[index].data, 'base64').length);
  }
  const decoded = inspect(outputs);
  assert.deepEqual(decoded.map(item => item.mime), outputs.map(item => item.mime));
  const [transparent, rotated, noisy] = decoded;
  assert.deepEqual(transparent.size, [100, 50]);
  assert.equal(transparent.left[3], 0);
  assert.equal(transparent.right[3], 127);
  assert.deepEqual(rotated.size, [100, 50]);
  assert.equal(rotated.orientation, 1);
  assert.ok(rotated.left[2] > 230 && rotated.right[0] > 230);
  assert.deepEqual(noisy.size, [480, 360]);
});

test('lossless ignores target width and preserves all oriented RGBA pixels', async () => {
  const alpha = { ...webp, data: images.alpha };
  const jobs = [png, jpeg, alpha].map(job => ({ ...job, width: 1, lossless: true }));
  const outputs = await resizeBatch(jobs);
  assert.ok(outputs.every(Boolean));
  const decoded = inspect([...jobs, ...outputs]);
  for (const [index, original] of decoded.slice(0, jobs.length).entries()) {
    const compressed = decoded[index + jobs.length];
    assert.deepEqual(compressed.size, original.size);
    assert.equal(compressed.hash, original.hash);
  }
});

test('width is an upper bound and quality controls WebP encoding', async () => {
  const source = { ...webp, data: images.lossy, width: 240 };
  const outputs = await resizeBatch([
    { ...png, width: 1280 }, { ...source, quality: 20 }, { ...source, quality: 90 },
  ]);
  assert.ok(outputs.every(Boolean));
  assert.deepEqual(inspect(outputs).map(item => item.size), [[400, 200], [240, 180], [240, 180]]);
  assert.ok(outputs[1].data.length < outputs[2].data.length);
});

test('invalid, oversized, animated and non-shrinking items fail independently', async () => {
  const corrupt = Buffer.from(images.png, 'base64');
  const chunk = corrupt.indexOf('IDAT');
  corrupt[chunk + 4 + corrupt.readUInt32BE(chunk - 4)] ^= 1;
  const invalid = [
    null,
    { ...png, data: 'data:image/png;base64,' + images.png },
    { ...png, data: 'YWJj' },
    { ...png, data: 'A'.repeat(16 * 1024 * 1024 + 4) },
    { ...png, mime: 'image/jpeg' },
    { ...png, mime: 'image/gif' },
    { ...png, width: 0 },
    { ...png, quality: 101 },
    { ...png, data: images.bomb },
    { ...png, data: corrupt.toString('base64') },
    { ...png, data: images.apng },
    { ...webp, data: images.animated },
    { ...png, data: images.tiny, lossless: true },
  ];
  const results = await resizeBatch([png, ...invalid, jpeg]);
  assert.ok(results[0] && results.at(-1));
  assert.deepEqual(results.slice(1, -1), Array(invalid.length).fill(null));
});

test('empty, cancelled and timed out batches leave no pending results', async () => {
  assert.deepEqual(await resizeBatch([]), []);
  const jobs = [png, webp];
  const controller = new AbortController();
  const pending = resizeBatch(jobs, { signal: controller.signal });
  controller.abort();
  assert.deepEqual(await pending, [null, null]);
  assert.deepEqual(await resizeBatch(jobs, { signal: controller.signal }), [null, null]);
  assert.deepEqual(await resizeBatch(jobs, { timeoutMs: 1 }), [null, null]);
});
