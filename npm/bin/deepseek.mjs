#!/usr/bin/env node
import path from 'node:path';

import { launch } from './launcher.mjs';

// npm и прежние ссылки в ~/.local/bin ведут на один файл.
// argv[1] сохраняет имя вызванной команды до разрешения ссылки.
const provider = path.basename(process.argv[1]) === 'dsh' ? undefined : 'deepseek';

launch(provider).then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
