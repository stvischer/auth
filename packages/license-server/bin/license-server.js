#!/usr/bin/env node
import { CliError, runCli } from '../src/cli.js';
import { ConfigurationError } from '../src/config.js';

runCli(process.argv.slice(2), process.env).catch((error) => {
  console.error(`✗ ${error.message}`);
  process.exit(error instanceof CliError || error instanceof ConfigurationError ? 2 : 1);
});
