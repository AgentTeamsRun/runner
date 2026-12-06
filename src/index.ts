#!/usr/bin/env node
process.title = 'AgentTeams Runner';
import { createRequire } from 'node:module';
import { runInitCommand } from './commands/init.js';
import { runStartCommand } from './commands/start.js';
import { runStatusCommand } from './commands/status.js';
import { runStopCommand } from './commands/stop.js';
import { runUninstallCommand } from './commands/uninstall.js';
import { runCleanupCommand } from './commands/cleanup.js';
import { runRestartCommand } from './commands/restart.js';
import { runUpdateCommand } from './commands/update.js';
import { logger } from './logger.js';
import { buildHelpText } from './help.js';

// When a host app (AgentTeams Desktop) runs this runner on its own Electron runtime, that marker
// must not leak into the AI tools this runner spawns — an Electron-based tool would start as Node.
if (process.env.AGENTTEAMS_RUNNER_MANAGED === '1') {
  delete process.env.ELECTRON_RUN_AS_NODE;

  // A managed runner must not outlive its host. If the host app crashes or is force-quit it never
  // gets to stop us, and an orphan would keep claiming work nobody can see. Watch the host's PID
  // and shut down the normal way (the SIGTERM handlers release the PID file and stop polling).
  const hostPid = Number(process.env.AGENTTEAMS_RUNNER_HOST_PID);
  if (Number.isInteger(hostPid) && hostPid > 0) {
    const watcher = setInterval(() => {
      try {
        process.kill(hostPid, 0);
      } catch (error) {
        // EPERM means the process exists but belongs to someone else — still alive.
        if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
        clearInterval(watcher);
        // Run the SIGTERM handlers directly. Sending ourselves the signal works on POSIX, but on Windows
        // it terminates the process at once without running them, leaving the PID file and any AI tool
        // this runner started behind.
        if (process.listenerCount('SIGTERM') > 0) process.emit('SIGTERM', 'SIGTERM');
        else process.exit(0);
      }
    }, 5_000);
    watcher.unref();
  }
}

const require = createRequire(import.meta.url);
const packageJson = require('../package.json') as { version?: string };
const daemonVersion = packageJson.version ?? '0.0.0';

const main = async () => {
  const [, , command, ...args] = process.argv;

  if (command === '-h' || command === '--help' || command === 'help') {
    process.stdout.write(buildHelpText());
    return;
  }

  if (command === '-v' || command === '--version' || command === 'version') {
    process.stdout.write(`${daemonVersion}\n`);
    return;
  }

  if (!command || command === 'start') {
    await runStartCommand();
    return;
  }

  if (command === 'init') {
    await runInitCommand(args);
    return;
  }

  if (command === 'status') {
    await runStatusCommand();
    return;
  }

  if (command === 'stop') {
    await runStopCommand();
    return;
  }

  if (command === 'restart') {
    await runRestartCommand();
    return;
  }

  if (command === 'update') {
    await runUpdateCommand();
    return;
  }

  if (command === 'uninstall') {
    await runUninstallCommand();
    return;
  }

  if (command === 'cleanup') {
    await runCleanupCommand(args);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
};

main().catch((error) => {
  logger.error('Daemon exited with error', {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
