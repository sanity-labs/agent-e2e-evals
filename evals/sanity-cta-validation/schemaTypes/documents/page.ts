import {defineArrayMember, defineField, defineType} from 'sanity'

export const page = defineType({
  name: 'page',
  title: 'Page',
  type: 'document',
  fields: [
    defineField({name: 'title', type: 'string', validation: (rule) => rule.required()}),
    defineField({
      name: 'sections',
      type: 'array',
      of: [defineArrayMember({type: 'hero'}), defineArrayMember({type: 'textSection'})],
    }),
  ],
})
