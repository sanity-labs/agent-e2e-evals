import {defineField, defineType} from 'sanity'

export const cta = defineType({
  name: 'cta',
  title: 'Call to action',
  type: 'object',
  fields: [
    defineField({name: 'label', type: 'string'}),
    defineField({
      name: 'internal',
      title: 'Internal path',
      type: 'string',
      description: 'A path on this site, like /pricing',
    }),
    defineField({name: 'external', title: 'External URL', type: 'url'}),
  ],
  // The frontend links to exactly one place, so a call to action needs one target, not both.
  validation: (rule) =>
    rule.custom<{internal?: string; external?: string}>((value) => {
      if (!value) return true
      const targets = [value.internal, value.external].filter(Boolean).length
      return targets === 1 ? true : 'Set exactly one of an internal path or an external URL'
    }),
})
