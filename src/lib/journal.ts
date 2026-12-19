import { getCollection, type CollectionEntry } from 'astro:content'

export const name = 'Ming 的图形笔记'
export const intro = '关于实时渲染、GPU 架构和图形 API 的个人技术博客。'
export const github = 'https://github.com/VanityNie'
export const root = import.meta.env.BASE_URL.replace(/\/$/, '') + '/'
export const url = (id: string) => root + 'posts/' + id + '/'
export const day = (date: Date) => date.toISOString().slice(0, 10)
export type Post = CollectionEntry<'posts'>

export async function articles() {
  const list = await getCollection('posts', post => !post.data.draft)
  return list.sort((a, b) => b.data.date.valueOf() - a.data.date.valueOf()
    || b.data.order - a.data.order || a.id.localeCompare(b.id))
}

export function duration(post: Post) {
  const source = post.body ?? ''
  const han = source.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = source.match(/[a-z0-9_]+/gi)?.length ?? 0
  return Math.max(1, Math.ceil(han / 310 + words / 175))
}
