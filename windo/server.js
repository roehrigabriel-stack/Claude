import { createApp } from './src/app.js';

const port = Number(process.env.PORT) || 3000;
const server = createApp({
  dbPath: process.env.DATABASE_PATH || 'data/windo.db',
  publicUrl: process.env.PUBLIC_URL,
  allowSignup: process.env.ALLOW_SIGNUP !== 'false',
});

server.listen(port, () => {
  console.log(`Windo running on http://localhost:${port}`);
});
