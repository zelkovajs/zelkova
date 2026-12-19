import type { ExitCode } from '@zelkovajs/core';

/** One option of a command. */
export interface CommandOption {
  /** The option, such as `--entry`. */
  name: string;
  /** The placeholder of the value, such as `<file>`. An option without it is a flag. */
  value?: string;
  /** True if the command needs the option. */
  required?: boolean;
  /** True if the option can occur more than one time. */
  repeat?: boolean;
  description: string;
}

/** One command of `zelkova`. `USAGE` and the CLI reference of the website come from this table. */
export interface CommandInfo {
  /** The words of the command after `zelkova`, such as `keys rewrap`. */
  name: string;
  /** The lines of the command in `USAGE`, at the right of the synopsis. */
  usage: readonly string[];
  /** What the command does, for the reference page. */
  description: string;
  options: readonly CommandOption[];
  /** The environment variables that the command reads. `ZELKOVA__*` stands for each setting variable. */
  variables: readonly string[];
  /** What an exit code means for this command, where it differs from `EXIT_CODES`. */
  exitCodes?: Partial<Record<ExitCode, string>>;
}

/** The variables of `loadConfig`. Each command reads them. */
const CONFIG_VARIABLES = ['ZELKOVA_CONFIG', 'ZELKOVA__*'];
/** The variables of `storeAccess`. A command that opens the store reads them. */
const STORE_VARIABLES = ['ZELKOVA_DATABASE_URL', 'ZELKOVA_MASTER_KEY_PROVIDER', 'ZELKOVA_MASTER_KEY', 'ZELKOVA_MASTER_KEY_REF', 'NODE_ENV'];
/** The variables that the application reads at startup. */
const APP_VARIABLES = ['ZELKOVA_SECRET_STORE', 'ZELKOVA_APP_VERSION', 'ZELKOVA_INSTANCE_ID', 'ZELKOVA_DEV', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_HEADERS'];

/** The variables that a command reads, other than the variables of `ENVIRONMENT_VARIABLES`. */
export const COMMAND_VARIABLES: Readonly<Record<string, string>> = {
  'ZELKOVA__*': 'A variable that sets one setting of the configuration, such as `ZELKOVA__RUNTIME__MAX_RUNNING`.',
  NODE_ENV:
    'If it is `production`, the `env` master key provider and the `env` secret store do not start, and `zelkova dev` does not run.',
  ZELKOVA_NEW_MASTER_KEY_PROVIDER: 'The provider of the new master key. The default is `env`.',
  ZELKOVA_NEW_MASTER_KEY: 'The new master key for the `env` provider: 32 bytes in Base64.',
  ZELKOVA_NEW_MASTER_KEY_REF:
    'The new master key for the `gcp-kms` provider: the resource name of the CryptoKey, without a key version.',
  'ZELKOVA_MIGRATE_URL__*':
    'The URL of the database of a PostgreSQL adapter with migrations, such as `ZELKOVA_MIGRATE_URL__CRM_DB` for the adapter `crm-db`. Use a role that can change the tables. Only `zelkova migrate` and `zelkova dev` read it. The running instance does not need it.',
};

export const COMMANDS: readonly CommandInfo[] = [
  {
    name: 'start',
    usage: ['Run the built application'],
    description: 'Imports the built entry file. The entry file creates the application and starts it. The process runs until a signal stops it.',
    options: [
      {
        name: '--entry',
        value: '<file>',
        description: 'The built entry file. The default is the `main` field of `package.json`, else `dist/main.js`.',
      },
    ],
    variables: [...CONFIG_VARIABLES, ...STORE_VARIABLES, ...APP_VARIABLES],
    exitCodes: {
      0: 'The application stopped after SIGTERM or SIGINT.',
      1: 'Startup failed after step 3, the shutdown failed or took longer than `app.shutdownTimeout`, or a second signal arrived.',
      2: 'The command line, the configuration or the application is not valid, or the entry file does not exist.',
    },
  },
  {
    name: 'dev',
    usage: ['Run from source, and restart on changes'],
    description:
      'Reads the development master key from `.zelkova/dev.key`, or creates it. Then it applies the pending migrations of Zelkova and of the application, and invites an owner if the database has no active owner. Last, it compiles the source, runs the application, and restarts it after each change. Before each restart, it applies the application migrations of the new source. It applies the migrations of a PostgreSQL adapter only if `ZELKOVA_MIGRATE_URL__<ADAPTER>` is set. The application allows each new model automatically. If the project depends on `@zelkovajs/adapter-browser`, the application module of the entry has a browser adapter and `browser.workerUrl` is not set, the command also starts a local browser worker in Docker. It writes the worker secret to `.zelkova/browser-worker.secret`, and it stops the worker at its end.',
    options: [
      { name: '--src', value: '<dir>', description: 'The source directory. The default is `src`.' },
      { name: '--entry', value: '<file>', description: 'The entry file in the source directory. The default is `src/main.ts`.' },
    ],
    // `zelkova dev` sets the master key variables and `ZELKOVA_DEV` itself.
    variables: [...CONFIG_VARIABLES, 'ZELKOVA_DATABASE_URL', 'NODE_ENV', 'ZELKOVA_MIGRATE_URL__*', ...APP_VARIABLES.filter((name) => name !== 'ZELKOVA_DEV')],
    exitCodes: {
      0: 'zelkova dev stopped after SIGTERM or SIGINT.',
      2: 'The command line or the configuration is not valid, `NODE_ENV` is `production`, or the local browser worker did not start.',
    },
  },
  {
    name: 'check',
    usage: ['Run the startup checks that need no database'],
    description:
      'Runs startup steps 1 to 3: the configuration, the application module and the roles. If a bootstrap variable is set, the command checks each bootstrap variable, as startup step 1 does. The command connects to no database.',
    options: [
      {
        name: '--entry',
        value: '<file>',
        description: 'The built entry file. Without it and without a built entry file, the command compiles `src/main.ts`.',
      },
    ],
    variables: [...CONFIG_VARIABLES, 'ZELKOVA_INSTANCE_ID', ...STORE_VARIABLES, 'ZELKOVA_SECRET_STORE'],
    exitCodes: { 0: 'The checks found no problem.' },
  },
  {
    name: 'config',
    usage: ['Print each configuration value and its source'],
    description:
      'Loads the configuration, and prints each value and its source. Then it prints each variable that only the environment sets. It prints a placeholder for each secret value.',
    options: [],
    variables: CONFIG_VARIABLES,
  },
  {
    name: 'migrate',
    usage: ['Apply the migrations, or list them'],
    description:
      'Applies each pending migration of the Zelkova modules and of the application to the system store. Then it cancels each unfinished run of a workflow version that the application does not have, with the reason `upgrade`. Then it applies the migrations of each PostgreSQL adapter to the database of that adapter.',
    options: [
      { name: '--status', description: 'List the applied and the pending migrations of each database. Apply no migration.' },
      {
        name: '--baseline',
        value: '<id>',
        description:
          'Record each pending application migration up to this ID as applied, and run none of them. Use it once for a database that has the tables already. Apply no other migration.',
      },
      {
        name: '--entry',
        value: '<file>',
        description:
          'The built entry file. Without it and without a built entry file, the command compiles `src/main.ts`. Without an application, the command cancels no run.',
      },
    ],
    variables: [...CONFIG_VARIABLES, ...STORE_VARIABLES, 'ZELKOVA_MIGRATE_URL__*'],
  },
  {
    name: 'keys rewrap',
    usage: ['Wrap each data key with a new master key', '(zelkova keys rewrap --help states how to give the keys)'],
    description:
      'Wraps each data key with a new master key in one transaction. No encrypted row changes. After a success, put the new key in the `ZELKOVA_MASTER_KEY` variables of each instance, and restart each instance.',
    options: [],
    variables: [
      ...CONFIG_VARIABLES,
      ...STORE_VARIABLES,
      'ZELKOVA_NEW_MASTER_KEY_PROVIDER',
      'ZELKOVA_NEW_MASTER_KEY',
      'ZELKOVA_NEW_MASTER_KEY_REF',
    ],
    exitCodes: { 2: 'The command line, the configuration or a master key variable is not valid.' },
  },
  {
    name: 'keys reset',
    usage: ['Start again after a lost master key', '(zelkova keys reset --help states the rules)'],
    description:
      'Use it only when nobody can unwrap a data key any more. Stop each instance first. Without `--confirm-data-loss`, the command lists the lost data keys and changes nothing. With it, the command marks each lost data key, makes a new data key with the master key of the `ZELKOVA_MASTER_KEY` variables, gives each lost internal key a new value and cancels each unfinished run whose input is lost. Each value that a lost data key encrypts stays unreadable. The command refuses while an instance runs, while the key service does not answer, and while a master key can still unwrap each data key.',
    options: [{ name: '--confirm-data-loss', description: 'Make the change. Without it, the command changes nothing.' }],
    variables: [...CONFIG_VARIABLES, ...STORE_VARIABLES],
    exitCodes: {
      0: 'The command made the change.',
      1: 'The command changed nothing: a check stopped it, or `--confirm-data-loss` was not given.',
    },
  },
  {
    name: 'accounts create-owner',
    usage: [
      'Create the first owner, or a recovery owner',
      'Give the owner application roles from the roles file',
      '(without a built entry, it compiles src/main.ts)',
    ],
    description: 'Creates an owner account, and prints its invitation URL. The URL is valid for 24 hours.',
    options: [
      { name: '--email', value: '<e>', required: true, description: 'The email of the owner.' },
      { name: '--name', value: '<n>', required: true, description: 'The display name of the owner.' },
      {
        name: '--role',
        value: '<name>',
        repeat: true,
        description: 'An application role from the roles file. Give the option one time for each role.',
      },
      {
        name: '--entry',
        value: '<file>',
        description: 'The built entry file that holds the roles file. The command reads it only with `--role`.',
      },
    ],
    variables: [...CONFIG_VARIABLES, ...STORE_VARIABLES],
    exitCodes: { 2: 'The command line or the configuration is not valid, or the roles file does not declare a role of `--role`.' },
  },
  {
    name: 'accounts reset-factors',
    usage: ['Reset the passkeys and the TOTP factor of an account', '(the recovery of a sole owner who lost each factor)'],
    description:
      'Issues a new invitation for an active account, and prints its URL. The URL is valid for 24 hours. The acceptance deletes the passkeys and the TOTP factor of the account, and the person then enrolls again. The command does not read the application module.',
    options: [{ name: '--email', value: '<e>', required: true, description: 'The email of the account.' }],
    variables: [...CONFIG_VARIABLES, ...STORE_VARIABLES],
    exitCodes: { 2: 'The command line or the configuration is not valid, or no active account has the email. The command then changes nothing.' },
  },
  {
    name: 'secrets export',
    usage: ['Write the stored secret values to a file', '(a move to a different secret store)'],
    description:
      'Decrypts each user credential in the table `secrets`, and writes it to a new file with the mode `0600`: one JSON object `{ "name", "kind", "value" }` on each line. The table holds the values of v0.8.0 and of the `database` secret store. The command skips each value whose data key is lost, and prints its name. It writes no value to standard output. It refuses a path that exists. Delete the file after you copy each value to the secret store.',
    options: [{ name: '--out', value: '<file>', required: true, description: 'The path of the new file.' }],
    variables: [...CONFIG_VARIABLES, ...STORE_VARIABLES],
    exitCodes: { 2: 'The command line or the configuration is not valid, or the file exists.' },
  },
  {
    name: 'secrets purge',
    usage: ['Delete the stored secret values', '(after a move to a different secret store)'],
    description:
      'Deletes each user credential from the table `secrets`, and writes one `secrets.purge` admin entry with the names. The internal keys stay. Run it after `zelkova migrate`, after the move to a different secret store and after the last v0.8.0 instance stops. The command refuses while a credential has no reference in the secret store, or while the `database` secret store uses it.',
    options: [
      {
        name: '--force',
        description: 'Delete also each credential that has no reference, or that the `database` secret store uses. Its value is then lost.',
      },
    ],
    variables: [...CONFIG_VARIABLES, ...STORE_VARIABLES],
    exitCodes: {
      2: 'The command line or the configuration is not valid, the migrations are not applied, or a credential has no reference or is in use by the `database` secret store.',
    },
  },
];

/** The synopsis of an option, such as `[--entry <file>]`. */
export function optionSynopsis(option: CommandOption): string {
  const text = option.value === undefined ? option.name : `${option.name} ${option.value}`;
  return option.required === true ? text : `[${text}]${option.repeat === true ? '...' : ''}`;
}

/** The width of the synopsis column in `USAGE`. */
const SYNOPSIS_WIDTH = 45;

/** The lines of a command in `USAGE`. A long synopsis goes on to the next line. */
function usageLines(command: CommandInfo): string[] {
  const synopsis: string[] = [];
  let line = command.name;
  for (const part of command.options.map(optionSynopsis)) {
    if (`${line} ${part}`.length > SYNOPSIS_WIDTH) {
      synopsis.push(line);
      line = `    ${part}`;
    } else {
      line = `${line} ${part}`;
    }
  }
  synopsis.push(line);
  const lines: string[] = [];
  for (let i = 0; i < Math.max(synopsis.length, command.usage.length); i++) {
    lines.push(`  ${(synopsis[i] ?? '').padEnd(SYNOPSIS_WIDTH)}  ${command.usage[i] ?? ''}`.trimEnd());
  }
  return lines;
}

/** The text of `zelkova help`. */
export const USAGE = ['Usage: zelkova <command>', '', 'Commands:', ...COMMANDS.flatMap(usageLines)].join('\n');
