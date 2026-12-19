import { expect, test } from '@playwright/test'

const site = 'https://vanitynie.github.io/blog/'
const queuePost = 'posts/webgpu-queue/'
const uploadPost = 'posts/uniform-ranges/'
const routes = ['./', 'archives/', 'about/', queuePost, uploadPost, 'posts/wave-field/']

for (const width of [360, 1440]) {
  test(`${width}px 宽度下各页面均可访问且没有横向溢出`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    for (const route of routes) {
      const response = await page.goto(route)
      expect(response.status(), route).toBe(200)
      await expect(page.locator('main')).toBeVisible()
      const overflow = await page.evaluate(async () => {
        await document.fonts.ready
        return document.documentElement.scrollWidth - document.documentElement.clientWidth
      })
      expect(overflow, route).toBe(0)
    }
    expect(errors).toEqual([])
  })
}

test('内部链接指向博客目录内可访问的资源', async ({ page, request, baseURL }) => {
  const paths = new Set()
  const origin = new URL(baseURL).origin
  for (const route of routes) {
    await page.goto(route)
    const links = await page.locator('a[href]').evaluateAll(items => items.map(item => item.href))
    for (const link of links) {
      const url = new URL(link)
      if (url.origin !== origin && url.origin !== new URL(site).origin) continue
      expect(url.pathname, link).toMatch(/^\/blog\//)
      paths.add(url.pathname + url.search)
      if (url.hash && url.pathname === new URL(page.url()).pathname) {
        const id = decodeURIComponent(url.hash.slice(1))
        expect(await page.evaluate(id => document.getElementById(id) !== null, id), link).toBe(true)
      }
    }
  }
  for (const route of routes) expect(paths).toContain(new URL(route, site).pathname)
  for (const path of paths) {
    const response = await request.get(path)
    expect(response.status(), path).toBe(200)
  }
})

test('RSS 与 Sitemap 包含已发布文章的完整网址', async ({ page, request }) => {
  async function readLinks(path, selector) {
    const response = await request.get(path)
    expect(response.status(), path).toBe(200)
    const xml = await response.text()
    return page.evaluate(({ xml, selector }) => {
      const doc = new DOMParser().parseFromString(xml, 'application/xml')
      if (doc.querySelector('parsererror')) throw new Error('XML 解析失败')
      return Array.from(doc.querySelectorAll(selector), node => node.textContent.trim())
    }, { xml, selector })
  }

  const rss = await readLinks('rss.xml', 'channel > item > link')
  const indexes = await readLinks('sitemap-index.xml', 'sitemap > loc')
  expect(indexes.length).toBeGreaterThan(0)
  const urls = []
  for (const index of indexes) {
    expect(index.startsWith(site), index).toBe(true)
    urls.push(...await readLinks(new URL(index).pathname, 'url > loc'))
  }
  for (const post of [queuePost, uploadPost, 'posts/wave-field/']) {
    expect(rss).toContain(new URL(post, site).href)
    expect(urls).toContain(new URL(post, site).href)
  }
})

test('归档可以选择标签、使用后退按钮并直接访问筛选网址', async ({ page }) => {
  await page.goto('archives/')
  const entries = page.locator('[data-entry]')
  const total = await entries.count()
  const count = async tag => entries.evaluateAll((nodes, label) =>
    nodes.filter(node => JSON.parse(node.dataset.tags).includes(label)).length, tag)
  await page.getByRole('button', {name: 'WebGPU', exact: true}).click()
  await expect(page.locator('[data-entry]:visible')).toHaveCount(await count('WebGPU'))
  await expect(page.locator('[data-entry] a[href="/blog/posts/webgpu-queue/"]')).toBeVisible()
  await page.goBack()
  await expect(page.locator('[data-entry]:visible')).toHaveCount(total)
  await page.goto('archives/?tag=RHI')
  await expect(page.locator('[data-entry]:visible')).toHaveCount(await count('RHI'))
})

test('播放波形后网格顶点发生变化，暂停后按钮状态更新', async ({ page }) => {
  await page.goto('./')
  const line = page.locator('[data-strip] path').first()
  const initial = await line.getAttribute('d')
  await page.getByRole('button', {name: '播放波形'}).click()
  await expect.poll(() => line.getAttribute('d')).not.toBe(initial)
  await page.getByRole('button', {name: '暂停波形'}).click()
  await expect(page.getByRole('button', {name: '播放波形'})).toHaveAttribute('aria-pressed', 'false')
})

test('搜索正文并打开结果，Escape 可关闭搜索窗口', async ({ page, baseURL }) => {
  await page.goto('./')
  const button = page.locator('button[data-search]:visible').first()
  const dialog = page.locator('dialog#search-dialog')
  await button.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await button.click()
  await dialog.locator('input').fill('writeBuffer')
  await dialog.locator("a[href$='/webgpu-queue/']").click()
  await expect(page).toHaveURL(new URL(queuePost, baseURL).href)
  await expect(page.locator('queue-lab')).toBeVisible()
})

test('重新载入页面后保留主题选择', async ({ page }) => {
  await page.goto('./')
  const html = page.locator('html')
  const button = page.locator('button[data-theme-toggle]:visible').first()
  await expect(html).toHaveAttribute('data-theme', /^(light|dark)$/)
  const original = await html.getAttribute('data-theme')
  const next = original === 'light' ? 'dark' : 'light'
  await button.click()
  await expect(html).toHaveAttribute('data-theme', next)
  await page.reload()
  await expect(html).toHaveAttribute('data-theme', next)
  await button.click()
  await expect(html).toHaveAttribute('data-theme', original)
})

test('上传实验根据阈值和更新对象重新计算分组与耗时', async ({ page }) => {
  await page.goto(uploadPost)
  const lab = page.locator('form.upload-lab')
  const cost = lab.locator('[name="callNs"]')
  await expect(cost).toBeEnabled()
  async function check(count, bytes, time, ranges) {
    await expect(lab.locator('[data-count]')).toHaveText(count)
    await expect(lab.locator('[data-bytes]')).toHaveText(bytes)
    await expect(lab.locator('[data-time]')).toHaveText(time)
    await expect(lab.locator('[data-ranges]')).toHaveText(ranges)
  }
  const original = ['2', '1,664 B', '1,232 ns', '[0, 960) · [2304, 3008)']
  await check(...original)
  for (let i = 0; i < 4; i++) await cost.press('ArrowLeft')
  await check('3', '1,344 B', '1,152 ns', '[0, 448) · [768, 960) · [2304, 3008)')
  await lab.locator('[name="object"][value="2"]').check()
  await check('2', '1,664 B', '1,152 ns', '[0, 960) · [2304, 3008)')
  await lab.locator('[name="byteNs"]').press('ArrowRight')
  await check('2', '1,664 B', '1,360 ns', '[0, 960) · [2304, 3008)')
  for (const object of await lab.locator('[name="object"]').all()) await object.uncheck()
  await check('0', '0 B', '0 ns', '无需上传')
  await lab.locator('.lab-reset').click()
  await check(...original)
})

test('WebGPU 回读共享区间和独立区间的左右像素', async ({ page }) => {
  await page.goto(queuePost)
  const lab = page.locator('queue-lab')
  const output = lab.locator('output')
  const shared = lab.locator('[data-mode="shared"]')
  const separate = lab.locator('[data-mode="separate"]')
  await expect(lab).toBeVisible()
  await expect(output).toContainText(/未提供 WebGPU|两种方式均写入/)

  async function unavailable() {
    await expect(shared).toBeDisabled()
    await expect(separate).toBeDisabled()
    await expect(lab.locator('canvas')).toBeHidden()
    const reason = await output.innerText()
    console.log('跳过像素回读测试。' + reason)
    test.skip(true, reason)
  }

  if ((await output.innerText()).includes('未提供 WebGPU')) await unavailable()
  await shared.click()
  await expect(output).toContainText(/左侧为|没有可用的 GPUAdapter/, { timeout: 15000 })
  if ((await output.innerText()).includes('没有可用的 GPUAdapter')) await unavailable()
  await expect(lab.locator('canvas')).toBeVisible()
  await expect(output).toContainText('左侧为绿色，右侧为绿色。')
  await expect(shared).toHaveAttribute('aria-pressed', 'true')
  await separate.click()
  await expect(output).toContainText('左侧为红色，右侧为绿色。')
  await expect(separate).toHaveAttribute('aria-pressed', 'true')
  console.log(await output.innerText())
})
