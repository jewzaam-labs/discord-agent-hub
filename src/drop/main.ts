// Entry: node src/drop/main.ts [config.json]. Refuses plain HTTP unless the config sets devInsecureLoopback.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, loadSecret } from './config.ts';
import { createDropServer } from './server.ts';

export function main(argv: string[]): void {
  const cfg = loadConfig(argv[0]);
  const secret = loadSecret(cfg.secretFile);
  for (const d of ['in', 'out']) fs.mkdirSync(path.join(cfg.root, d), { recursive: true });
  const server = createDropServer({
    config: cfg,
    secret,
    usedFile: path.join(cfg.root, 'used-tokens.json'),
    log: console.error,
  });
  server.listen(cfg.port, cfg.host, () => {
    const a = server.address();
    console.log(
      `drop listening on ${cfg.devInsecureLoopback ? 'http' : 'https'}://${cfg.host}:${typeof a === 'object' && a ? a.port : cfg.port}`,
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`drop: ${(e as Error).message}`);
    process.exit(1);
  }
}
