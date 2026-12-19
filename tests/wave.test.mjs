import test from 'node:test'
import assert from 'node:assert/strict'
import { cols, rows, project, mesh, surface } from '../src/lib/wave.mjs'

test('检查中心顶点的高度、投影位置和网格条带数量', () => {
  const y = 90 + 44 * Math.cos(0.4) + 28
  assert.equal(surface(0, 0, 0), y)
  assert.deepEqual(project(cols / 2, rows / 2, 0), [300, 208 - y])
  assert.equal(mesh(0).length, rows)
  assert.notDeepEqual(mesh(0), mesh(1))
})

test('在完整周期中采样全部顶点，检查画面边界', () => {
  for (let step = 0; step <= 640; step++) {
    const time = step * 20 * Math.PI / 640
    for (let i = 0; i <= cols; i++) {
      for (let j = 0; j <= rows; j++) {
        const [x, y] = project(i, j, time)
        assert.ok(x >= 0 && x <= 600 && y >= 0 && y <= 352)
      }
    }
  }
})
