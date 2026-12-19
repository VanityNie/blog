import rss from '@astrojs/rss'
import type { APIContext } from 'astro'
import { articles, intro, name, root, url } from '../lib/journal'

export async function GET({ site }: APIContext) {
  return rss({
    site: new URL(root, site),
    title: name,
    description: intro,
    customData: '<language>zh-CN</language>',
    items: (await articles()).map(({ id, data }) => ({
      title: data.title,
      pubDate: data.date,
      description: data.description,
      link: new URL(url(id), site).href,
      categories: data.tags
    }))
  })
}
