import { createApp } from './app.js';
import { realDeps } from './supabase.js';
const port = Number(process.env.PORT ?? 4000);
createApp(realDeps()).listen(port, () => console.log(`inku-api on :${port}`));
