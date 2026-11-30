import { createApp } from '../src/app.js';
import { realDeps } from '../src/supabase.js';
export default createApp(realDeps());   // Vercel serverless: Express app is the handler; no in-memory state
