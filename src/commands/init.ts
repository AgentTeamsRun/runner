import { DaemonApiClient } from '../api-client.js';
import { logger } from '../logger.js';
import { resolveApiUrlForInit, writeDaemonConfigFile } from '../config.js';
import { registerAutostart } from '../autostart.js';
import { resolveInvokedName } from '../help.js';

export type InitOptions = {
  token?: string;
  tokenStdin: boolean;
  apiUrl?: string;
  noAutostart: boolean;
};

/** Environment variable the runner itself already reads its token from. */
export const INIT_TOKEN_ENV = 'AGENTTEAMS_DAEMON_TOKEN';

export const parseInitArgs = (argv: string[]): InitOptions => {
  const options: InitOptions = { noAutostart: false, tokenStdin: false };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === '--token') {
      options.token = argv[i + 1];
      i += 1;
      continue;
    }

    if (arg === '--token-stdin') {
      options.tokenStdin = true;
      continue;
    }

    if (arg === '--api-url') {
      options.apiUrl = argv[i + 1];
      i += 1;
      continue;
    }

    if (arg === '--no-autostart') {
      options.noAutostart = true;
    }
  }

  return options;
};

type InitTokenSources = {
  env?: NodeJS.ProcessEnv;
  readStdin?: () => Promise<string>;
};

const readAllStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
};

/**
 * Where the token comes from, most explicit first: `--token`, then stdin when
 * `--token-stdin` asks for it, then the environment.
 *
 * `--token` puts the secret in the process list for as long as init runs. That is
 * fine for a person pasting it once, but a program that sets the runner up on
 * someone's behalf should not leave it there — stdin and the environment exist for
 * that caller. Stdin is read only on request, never probed: an init started from a
 * script with an open pipe would otherwise hang waiting for input nobody sends.
 */
export const resolveInitToken = async (
  options: Pick<InitOptions, 'token' | 'tokenStdin'>,
  sources: InitTokenSources = {},
): Promise<string | null> => {
  const fromFlag = options.token?.trim();
  if (fromFlag) return fromFlag;

  if (options.tokenStdin) {
    const fromStdin = (await (sources.readStdin ?? readAllStdin)()).trim();
    if (fromStdin) return fromStdin;
  }

  const fromEnv = (sources.env ?? process.env)[INIT_TOKEN_ENV]?.trim();
  return fromEnv ? fromEnv : null;
};

export const runInitCommand = async (argv: string[]): Promise<void> => {
  const options = parseInitArgs(argv);
  const daemonToken = await resolveInitToken(options);

  if (!daemonToken) {
    throw new Error(
      `Missing token. Usage: ${resolveInvokedName()} init --token <token> [--api-url <url>] [--no-autostart]\n` +
        `The token can also be piped in with --token-stdin or set in ${INIT_TOKEN_ENV}.`,
    );
  }

  const apiUrl = await resolveApiUrlForInit(options.apiUrl);

  const client = new DaemonApiClient(apiUrl, daemonToken);
  const daemon = await client.validateDaemonToken();

  const configPath = await writeDaemonConfigFile({
    daemonToken,
    apiUrl,
  });

  logger.info('Daemon init completed', {
    daemonId: daemon.id,
    memberId: daemon.memberId,
    osType: daemon.osType,
    configPath,
  });

  if (!options.noAutostart) {
    const result = await registerAutostart({ token: daemonToken, apiUrl });

    if (result.registered) {
      logger.info('Autostart registered', {
        platform: result.platform,
        servicePath: result.servicePath,
      });
    }
  } else {
    logger.info('Autostart skipped (--no-autostart)');
  }
};
