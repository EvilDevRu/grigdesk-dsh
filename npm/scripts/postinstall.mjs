#!/usr/bin/env node
/**
 * postinstall npm-пакета: ставит ELF версии пакета. Команды терминала уже создал npm по `bin`.
 * Отказ сети или контрольной суммы завершает установку кодом 1: пакет без ELF бесполезен,
 * а `dsh install` повторяет попытку позже без переустановки пакета.
 */
import { install } from '../bin/launcher.mjs';

// Только явный запуск install после серверных проверок может публиковать кандидат.
// Унаследованная переменная не даёт postinstall права переключить рабочую версию.
const env = { ...process.env };

delete env.GRIGDESK_DSH_APPROVED_SHA256;

install({ env, log: (line) => process.stderr.write(`${line}\n`) }).catch((error) => {
  process.stderr.write(`Установка DeepSeek Harness не завершена: ${error.message}\n`
    + 'Повторите позже командой `dsh install` (нужна сеть до GitHub Releases).\n');
  process.exitCode = 1;
});
