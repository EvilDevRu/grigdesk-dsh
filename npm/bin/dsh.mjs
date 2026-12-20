#!/usr/bin/env node
// Единственная точка входа npm bin: поставщик выбирается в чате или флагом -p.
import { launch } from './launcher.mjs';

launch().then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
