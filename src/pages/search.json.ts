import { articles, url } from '../lib/journal'

export async function GET() {
  return Response.json((await articles()).map(post => ({
    title: post.data.title,
    description: post.data.description,
    tags: post.data.tags,
    url: url(post.id),
    body: post.body
  })))
}
