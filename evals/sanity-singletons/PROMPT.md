Editors need three fixed documents in this Studio, and the website looks them up by these exact IDs:

- Site settings: one `siteSettings` document with the ID `siteSettings`. Editors open it straight from the sidebar, and there is only ever one: they cannot create another, duplicate it, or delete it.
- Two seasonal campaigns, both `campaign` documents: "Spring campaign" (ID `springCampaign`) and "Summer campaign" (ID `summerCampaign`), each opened straight from the sidebar. The first time an editor opens one, its `season` field is already set to `spring` or `summer`. Neither fixed campaign can be duplicated or deleted, and editors cannot create additional Spring or Summer copies from any "New" menu.
- Editors still create, browse, duplicate, and delete their other one-off campaigns as they do today.
- Everything else in the sidebar keeps working: editors still find and create posts, authors, and pages.

There is example content in `data/sample.ndjson`. Do not add or upgrade dependencies or change `tsconfig.json`, and do not connect to a live dataset or deploy anything: just get the Studio code ready.
