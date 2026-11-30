try { process.loadEnvFile('.env'); } catch { /* env may come from the shell */ }
const { createApp } = await import('./app.js');
const { realDeps } = await import('./supabase.js');
const port = Number(process.env.PORT ?? 4000);
createApp(realDeps()).listen(port, () => console.log(`inku-api on :${port}`));
export {};
