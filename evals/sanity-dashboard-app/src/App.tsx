import { SanityApp } from '@sanity/sdk-react';
import { EditorialOverview } from './EditorialOverview';

export function App() {
  return (
    <SanityApp
      config={{
        projectId: 'editorial-proj',
        dataset: 'production',
      }}
      fallback={<div>Loading app…</div>}
    >
      <EditorialOverview />
    </SanityApp>
  );
}

export default App;
