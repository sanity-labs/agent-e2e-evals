import {documentEventHandler} from '@sanity/functions'

interface ArticleEvent {
  _id: string
  title?: string
  slug?: string
}

export const handler = documentEventHandler<ArticleEvent>(async ({event}) => {
  console.log('Indexing article', event.data._id, event.data.slug ?? '')
})
