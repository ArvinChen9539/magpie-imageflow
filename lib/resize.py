import base64
from io import BytesIO
import json
import struct
import sys
import warnings

from PIL import Image, ImageOps, PngImagePlugin


FORMATS = {'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WEBP'}
MAX_BYTES = 12 * 1024 * 1024
MAX_LINE = MAX_BYTES * 4 // 3 + 256
MAX_SIDE = 16383
Image.MAX_IMAGE_PIXELS = 16_000_000
PngImagePlugin.MAX_TEXT_MEMORY = 2 * 1024 * 1024
warnings.simplefilter('error', Image.DecompressionBombWarning)


class SmallerBuffer(BytesIO):
    def __init__(self, original_size):
        super().__init__()
        self.original_size = original_size

    def write(self, data):
        if self.tell() + len(data) >= self.original_size:
            raise ValueError('Output is not smaller')
        return super().write(data)


def safe_webp(raw):
    if raw[:4] != b'RIFF' or raw[8:12] != b'WEBP':
        return False
    chunk = raw[12:16]
    if chunk == b'VP8X':
        if raw[20] & 2:
            return False
        width = 1 + int.from_bytes(raw[24:27], 'little')
        height = 1 + int.from_bytes(raw[27:30], 'little')
    elif chunk == b'VP8L':
        dimensions = int.from_bytes(raw[21:25], 'little')
        width = 1 + (dimensions & 0x3FFF)
        height = 1 + ((dimensions >> 14) & 0x3FFF)
    elif chunk == b'VP8 ':
        width, height = struct.unpack_from('<HH', raw, 26)
        width &= 0x3FFF
        height &= 0x3FFF
    else:
        return False
    return max(width, height) <= MAX_SIDE and width * height <= Image.MAX_IMAGE_PIXELS


def encode(image, job, output):
    if job['lossless']:
        if image.mode == 'CMYK':
            return None
        image.save(output, 'PNG', optimize=True)
        return 'image/png'

    if job['mime'] == 'image/jpeg':
        if image.mode == 'CMYK':
            image = image.convert('RGB')
        image.thumbnail((job['width'], MAX_SIDE), Image.Resampling.LANCZOS)
        image.save(output, 'JPEG', quality=job['quality'], optimize=True)
        return 'image/jpeg'

    if image.mode not in ('RGB', 'RGBA') or 'transparency' in image.info:
        image = image.convert('RGBA')
    image.thumbnail((job['width'], MAX_SIDE), Image.Resampling.LANCZOS)
    image.save(output, 'WEBP', quality=job['quality'])
    return 'image/webp'


def resize(job):
    expected = FORMATS[job['mime']]
    raw = base64.b64decode(job['data'], validate=True)
    if not raw or len(raw) > MAX_BYTES:
        return None
    if expected == 'WEBP' and not safe_webp(raw):
        return None
    with BytesIO(raw) as source, SmallerBuffer(len(raw)) as output:
        if expected == 'PNG':
            with Image.open(source, formats=['PNG']) as check:
                if raw[24] == 16 or check.get_format_mimetype() != 'image/png':
                    return None
                check.verify()
            source.seek(0)
        with Image.open(source, formats=[expected]) as image:
            if image.format != expected or max(image.size) > MAX_SIDE:
                return None
            if getattr(image, 'n_frames', 1) != 1:
                return None
            ImageOps.exif_transpose(image, in_place=True)
            image.info.pop('exif', None)
            mime = encode(image, job, output)
        if not mime or not 0 < output.tell() < len(raw):
            return None
        return {'data': base64.b64encode(output.getvalue()).decode('ascii'), 'mime': mime}


def main():
    for _ in range(16):
        line = sys.stdin.buffer.readline(MAX_LINE + 1)
        if not line or len(line) > MAX_LINE:
            return
        try:
            result = resize(json.loads(line))
        except Exception:
            result = None
        print(json.dumps(result), flush=True)


if __name__ == '__main__':
    main()
