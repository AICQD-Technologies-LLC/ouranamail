import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 4545);

const { app, scheduler } = createApp({
  webDistPath: path.resolve(__dirname, '../../web/dist'),
});

scheduler.start();

app.listen(port, () => {
  console.log(`OuranaMail server running on http://localhost:${port}`);
  console.log(`  REST API : http://localhost:${port}/api/health`);
  console.log(`  MCP HTTP : http://localhost:${port}/mcp`);
});
