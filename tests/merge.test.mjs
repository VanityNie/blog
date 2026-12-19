import assert from 'node:assert/strict';
import test from 'node:test';
import { planUploads } from '../src/lib/merge.mjs';

test('文章算例的上传区间、字节数和预计耗时', () => {
  const indices = [0, 1, 3, 9, 10, 11];
  assert.deepEqual(planUploads(indices, 200, 0.5), {
    ranges: [{ start: 0, end: 960 }, { start: 2304, end: 3008 }],
    bytes: 1664,
    estimatedNs: 1232,
  });
  for (const [callNs, calls, bytes] of [[0, 6, 1152], [160, 3, 1344], [672, 2, 1664], [673, 1, 3008]]) {
    const result = planUploads(indices, callNs, 0.5);
    assert.equal(result.ranges.length, calls);
    assert.equal(result.bytes, bytes);
  }
});

test('没有更新对象时无需调用，只有最后一个对象变化时不包含尾部空隙', () => {
  assert.deepEqual(planUploads([], 200, 0.5), { ranges: [], bytes: 0, estimatedNs: 0 });
  assert.deepEqual(planUploads([11], 200, 0.5), {
    ranges: [{ start: 2816, end: 3008 }], bytes: 192, estimatedNs: 296,
  });
});

test('非法参数立即报错', () => {
  for (const indices of [[0, 0], [5, 4], [-1], [12], [1.5]]) {
    assert.throws(() => planUploads(indices, 200, 0.5), RangeError);
  }
  for (const [callNs, byteNs] of [[-1, 0.5], [200, 0], [NaN, 1], [0, Infinity]]) {
    assert.throws(() => planUploads([0], callNs, byteNs), RangeError);
  }
});

test('枚举所有分组，验证每种更新组合的最小耗时及相同耗时下的最少字节数', () => {
  const objects = [0, 1, 3, 6, 10, 11];
  for (let selection = 1; selection < 2 ** objects.length; selection++) {
    const indices = objects.filter((_, i) => selection & (1 << i));
    for (const [callNs, byteNs] of [[0, 1], [32, 0.5], [160, 0.5], [200, 0.5], [500, 1.125], [800, 0.125]]) {
      let bestNs = Infinity;
      let fewestBytes = Infinity;
      for (let cuts = 0; cuts < 2 ** (indices.length - 1); cuts++) {
        let calls = 0;
        let bytes = 0;
        let first = 0;
        for (let i = 0; i < indices.length; i++) {
          if (i === indices.length - 1 || (cuts & (1 << i))) {
            bytes += (indices[i] - indices[first]) * 256 + 192;
            calls++;
            first = i + 1;
          }
        }
        const ns = calls * callNs + bytes * byteNs;
        if (ns < bestNs || (ns === bestNs && bytes < fewestBytes)) {
          bestNs = ns;
          fewestBytes = bytes;
        }
      }
      const result = planUploads(indices, callNs, byteNs);
      assert.equal(result.estimatedNs, bestNs);
      assert.equal(result.bytes, fewestBytes);
    }
  }
});
