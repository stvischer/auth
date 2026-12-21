// Entry point of the sandbox customer server: config → @stvischer/auth-server → HTTP server.
// Runs as customer-a and customer-b (and customer-a-2 under the `multi` profile), configured
// only through environment variables (design C2). Started by Compose with `node --watch`.
import { checkStateDir, ConfigError, describeConfig, loadConfig } from './config.mjs';
import { createCustomerServer } from './app.mjs';

const SHUTDOWN_TIMEOUT_MS = 3000;

function log(...args) {
  console.log(new Date().toISOString(), `[customer-server:${process.env.INSTANCE ?? '?'}]`, ...args);
}

function fail(message) {
  console.error(new Date().toISOString(), `[customer-server:${process.env.INSTANCE ?? '?'}]`, message);
  process.exit(1);
}

let config;
try {
  config = loadConfig(process.env);
  await checkStateDir(config.auth.stateDir);
} catch (error) {
  if (error instanceof ConfigError) fail(error.message);
  throw error;
}
log('configuration', JSON.stringify(describeConfig(config)));

// app.mjs and the test fake rely only on handle, attach, verifyRequest and close (design C4).
const authServerPackage = await import('@stvischer/auth-server');
if (typeof authServerPackage.createAuthServer !== 'function') fail('@stvischer/auth-server does not export createAuthServer()');
const auth = await authServerPackage.createAuthServer(config.auth);

const server = createCustomerServer({ config, auth, log });
server.listen(config.server.port, () => log(`listening on ${config.server.port}`));

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received, shutting down`);
  // Not unref()'d on purpose: if auth.close() never settles and holds no handle, the process
  // would otherwise just run out of work and exit 0, hiding the hang.
  setTimeout(() => {
    log(`shutdown took longer than ${SHUTDOWN_TIMEOUT_MS} ms, exiting anyway`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  server.close(); // stop accepting connections
  server.closeIdleConnections();
  try {
    await auth.close(); // closes WebSockets normally and flushes state to STATE_DIR
  } catch (error) {
    log('auth.close() failed', error);
  }
  server.closeAllConnections();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
