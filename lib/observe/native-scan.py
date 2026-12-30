"""Private streaming helper. No config, model, URL, file output or pixel conversion.

Only the capabilities phase may return 72 to select the portable scanner.
After reading begins *any* failure invalidates the entire analysis.
"""
import ctypes as ct
import os
import struct
import sys
from pathlib import Path


def configure(kernel):
    import av
    import numpy as np

    if (sys.platform != 'win32' or sys.byteorder != 'little' or sys.version_info < (3, 11)
            or av.library_versions['libavcodec'][0] != 63):
        raise RuntimeError
    numba = None
    if kernel == 'jit':
        import numba
        if numba.config.DISABLE_JIT:
            raise RuntimeError
    # Match CLI -max_alloc on the *already loaded* FFmpeg in the local PyAV
    # wheel. Never search PATH for a DLL or load one using a media filename.
    major = av.library_versions['libavutil'][0]
    (path,) = (Path(av.__file__).parent.parent / 'av.libs').glob(f'avutil-{major}-*.dll')
    existing = ct.windll.kernel32.GetModuleHandleW
    existing.argtypes, existing.restype = [ct.c_wchar_p], ct.c_void_p
    handle = existing(str(path))
    if not handle:
        raise RuntimeError
    lib = ct.CDLL(str(path), handle=handle)
    if lib.avutil_version() >> 16 != major:
        raise RuntimeError
    lib.av_max_alloc.argtypes, lib.av_max_alloc.restype = [ct.c_size_t], None
    lib.av_max_alloc(192 * 1024 * 1024)
    av.logging.set_level(av.logging.ERROR)
    return av, numba, np


def mark(a, b, bits, step, words, mask):
    # Each thread owns complete rows. Each component pass is a barrier;
    # skip work only after this same source tile is proven different.
    for row in numba.prange(bits.shape[0]):
        i = np.int64(row)
        bottom = min((i + 1) * step, a.shape[0])
        for j in range(bits.shape[1]):
            if bits[i, j]:
                continue
            right = min((j + 1) * words, a.shape[1])
            for y in range(i * step, bottom):
                delta = np.uint64(0)
                for x in range(j * words, right):
                    delta |= a[y, x] ^ b[y, x]
                if delta & mask:
                    bits[i, j] = 1
                    break


def sample(plane, columns, rows, out, mask):
    for y in range(54):
        for x in range(96):
            total = 0
            for j in range(4):
                for i in range(4):
                    total += plane[rows[y * 4 + j], columns[x * 4 + i]] & mask
            out[y, x] = total


def require(ok):
    if not ok:
        raise ValueError


def deny_open(*args):
    raise OSError


def view(p, w, h, unit):
    pitch = p.line_size
    require((p.width, p.height) == (w, h) and w * unit <= pitch <= w * unit + 4096
            and (h - 1) * pitch + w * unit <= p.buffer_size)
    data = np.ndarray((h, w), dtype='u1' if unit == 1 else '<u2', buffer=p, strides=(pitch, unit))
    require(data.flags.aligned)
    data.flags.writeable = False
    return data


class Vector:
    """No compilation or cache. Scratch is bounded by geometry, not duration."""
    def __init__(self, rows, cols, unit, word, picks):
        # At most 32 + 8 MiB at the 4096x4096 limit. The two chroma planes
        # share scratch, and right/bottom tails stay zero, not decoder padding.
        self.scratch = {s: np.zeros((rows * s, cols * s * unit // word), dtype=f'<u{word}') for s in (32, 16)}
        self.picks = picks
        self.pitch = [None] * 3
        self.indices = [None] * 3  # at most 3 * 54 * 96 * 16 native indices

    def mark(self, a, b, bits, step, words, mask):
        buf = self.scratch[step]
        np.bitwise_xor(a, b, out=buf[:a.shape[0], :a.shape[1]])
        rows, cols = bits.shape
        row = np.bitwise_or.reduce(buf.reshape(rows, step, cols, words), axis=1)
        tile = np.bitwise_or.reduce(row, axis=2)
        bits |= (tile & np.asarray(mask, dtype=tile.dtype)) != 0

    def sample(self, plane, data, k, out, mask):
        # view() already checked the extent and alignment. A decoder can
        # change pitch between frames; only reuse offsets for this exact pitch.
        h, w = data.shape
        pitch = data.strides[0] // data.itemsize
        if self.pitch[k] != pitch:
            x, y = self.picks[k]
            coords = y[:, None] * pitch + x[None, :]
            self.indices[k] = coords.reshape(54, 4, 96, 4).transpose(0, 2, 1, 3).copy().reshape(54, 96, 16)
            self.pitch[k] = pitch
        flat = np.ndarray(((h - 1) * pitch + w,), dtype=data.dtype, buffer=plane)
        picked = flat[self.indices[k]]
        if data.itemsize == 2:
            picked &= mask
        # Integer sums only (16 * 1023 fits); JS still owns quantization.
        np.add.reduce(picked, axis=2, dtype=np.uint16, out=out)


def scan(kernel):
    path, fmt, codec, pixels = sys.argv[2:6]
    width, height, number, ticks, scale, count, threads = map(int, sys.argv[6:])
    require(os.path.isabs(path) and fmt in ('mov', 'matroska') and codec in ('hevc', 'h264')
            and pixels in ('yuv420p', 'yuv420p10le') and 2 <= threads <= 6)
    require(384 <= width <= 4096 and width % 2 == 0 and 216 <= height <= 4096 and 0 <= number < 8)
    unit = 1 if pixels == 'yuv420p' else 2
    mask = 255 if unit == 1 else 1023
    # Never read padding. Choose one word width dividing all three planes,
    # including odd chroma widths (e.g. a 1902 pixel display aperture).
    word = next(w for w in (8, 4, 2, 1) if (width // 2 * unit) % w == 0)
    word_mask = np.uint64(sum(mask << shift for shift in range(0, word * 8, unit * 8)))
    word_type = f'<u{word}'
    rows, cols = (height + 31) // 32, (width + 31) // 32
    marks = np.empty((rows, cols), np.uint8)
    sums = np.empty((3, 54, 96), '<u2')
    x = ((2 * np.arange(384) + 1) * width) // 768
    y = ((2 * np.arange(216) + 1) * height) // 432
    picks = [(x, y), (x // 2, y // 2), (x // 2, y // 2)]
    vector = Vector(rows, cols, unit, word, picks) if kernel == 'vector' else None
    if vector:
        mark_tiles = vector.mark
    else:
        mark_tiles = numba.njit(cache=False, boundscheck=True, parallel=True)(mark)
        sample_cells = numba.njit(cache=False, boundscheck=True)(sample)
    options = dict(protocol_whitelist='file', max_streams='8', threads=str(threads),
                   err_detect='crccheck+explode', max_pixels='36000000', format_whitelist='matroska,webm')
    if fmt == 'mov':
        options.update(format_whitelist='mov,mp4,m4a,3gp,3g2,mj2', enable_drefs='0', use_absolute_path='0')
    before = av.logging.get_last_error()[0]
    seen = 0
    previous = None
    send = sys.stdout.buffer.write
    with open(path, 'rb') as src, av.open(src, mode='r', format=fmt, options=options, io_open=deny_open) as container:
        stream = container.streams[number]
        ctx = stream.codec_context
        require(stream.type == 'video' and stream.index == number and ctx.name == codec)
        ctx.thread_type, ctx.thread_count = 'AUTO', threads
        for packet in container.demux(stream):
            require(not packet.is_corrupt and packet.stream.index == number)
            for frame in packet.decode():
                require(seen < count and not frame.is_corrupt and frame.pts is not None
                        and (frame.width, frame.height, frame.format.name) == (width, height, pixels)
                        and (frame.time_base.numerator, frame.time_base.denominator) == (ticks, scale))
                planes = frame.planes
                require(len(planes) == 3)
                current = [view(plane, width if not k else width // 2,
                                height if not k else (height + 1) // 2, unit) for k, plane in enumerate(planes)]
                marks.fill(0)
                for k, data in enumerate(current):
                    if previous is not None:
                        step = 16 if k else 32
                        a, b = data.view(word_type), previous[k].view(word_type)
                        require(a.flags.aligned and b.flags.aligned)
                        mark_tiles(a, b, marks, step, step * unit // word, word_mask)
                    if vector:
                        vector.sample(planes[k], data, k, sums[k], mask)
                    else:
                        sample_cells(data, *picks[k], sums[k], mask)
                require(av.logging.get_last_error()[0] == before)
                send(struct.pack('<4sIq', b'VLN1', seen, frame.pts))
                send(np.packbits(marks, bitorder='little'))
                send(sums)
                previous = current
                seen += 1
    require(seen == count and av.logging.get_last_error()[0] == before)
    sys.stdout.buffer.flush()


if __name__ == '__main__':
    if len(sys.argv) != 13 or sys.argv[1] not in ('vector', 'jit'):
        sys.exit(1)
    try:
        av, numba, np = configure(sys.argv[1])
    except Exception:
        sys.exit(72)
    try:
        scan(sys.argv[1])
    except Exception:
        sys.exit(1)
