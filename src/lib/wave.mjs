export const cols = 54
export const rows = 38

// 三组方向不同的行波，网格中心保留完整振幅。
export function surface(x, z, t) {
  const envelope = Math.exp(-1.75 * (x * x + z * z))
  const height = 90 * Math.cos(5.6 * x + 2.2 * z - 1.4 * t)
    + 44 * Math.cos(6 * z - 3.4 * x - 1.1 * t + 0.4)
    + 17 * Math.sin(11 * x + 8 * z - 2.2 * t)
  return envelope * (height + 28)
}

export function project(i, j, t) {
  const x = 2 * i / cols - 1
  const z = 2 * j / rows - 1
  return [300 + 199 * x - 82 * z, 208 + 39 * x + 64 * z - surface(x, z, t)]
}

export function mesh(t) {
  const points = Array.from({ length: rows + 1 }, (_, j) =>
    Array.from({ length: cols + 1 }, (_, i) => {
      const [x, y] = project(i, j, t)
      return Math.round(x * 10) / 10 + ',' + Math.round(y * 10) / 10
    }))
  return points.slice(1).map((front, j) => {
    const back = points[j]
    const patch = 'M' + back.join(' ') + ' ' + [...front].reverse().join(' ') + 'Z'
    const wires = front.slice(1, -1).map((pt, i) => 'M' + pt + ' ' + back[i + 1]).join('')
    return { patch, wires }
  })
}
