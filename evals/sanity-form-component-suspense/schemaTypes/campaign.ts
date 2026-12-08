import { defineArrayMember, defineField, defineType } from 'sanity';
import { CampaignCreativesInput } from '../components/CampaignCreativesInput';

export const campaign = defineType({
  name: 'campaign',
  title: 'Campaign',
  type: 'document',
  fields: [
    defineField({
      name: 'title',
      title: 'Title',
      type: 'string',
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'creatives',
      title: 'Creatives',
      type: 'array',
      of: [defineArrayMember({ type: 'reference', to: [{ type: 'creative' }] })],
      components: {
        input: CampaignCreativesInput,
      },
    }),
  ],
});
