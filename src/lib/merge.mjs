export const RECORD_BYTES = 192;
export const STRIDE_BYTES = 256;
export const OBJECT_COUNT = 12;

/**
 * @param {number[]} indices 按编号递增的更新对象
 * @param {number} callNs 每次调用的固定耗时
 * @param {number} byteNs 每传输一个字节的耗时
 */
export function planUploads(indices, callNs, byteNs) {
  if (!Number.isFinite(callNs) || callNs < 0 || !Number.isFinite(byteNs) || byteNs <= 0) {
    throw new RangeError('调用耗时必须为非负数，字节耗时必须为正数。');
  }

  /** @type {{ start: number, end: number }[]} */
  const ranges = [];
  let bytes = 0;
  for (const index of indices) {
    const start = index * STRIDE_BYTES;
    const end = start + RECORD_BYTES;
    const previous = ranges.at(-1);
    if (!Number.isInteger(index) || index < 0 || index >= OBJECT_COUNT || (previous && start < previous.end)) {
      throw new RangeError('对象编号必须在有效范围内并且严格递增。');
    }

    // 合并代价与调用开销相等时，保留两个区间以减少上传量。
    if (previous && (start - previous.end) * byteNs < callNs) {
      bytes += end - previous.end;
      previous.end = end;
    } else {
      ranges.push({ start, end });
      bytes += RECORD_BYTES;
    }
  }
  return { ranges, bytes, estimatedNs: ranges.length * callNs + bytes * byteNs };
}
