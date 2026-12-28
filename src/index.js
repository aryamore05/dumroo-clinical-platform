import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from './research-summary.mjs';

const port = Number(process.env.PORT ?? 3000);
export const app = createApp();

// Importing this module exposes the app for tests without binding a port.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  app.listen(port, () => {
    console.log(`Dumroo Mini Clinical Data Platform listening on port ${port}`);
  });
}
