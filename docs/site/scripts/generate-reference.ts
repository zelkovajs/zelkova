// Generates the configuration reference and the CLI reference of the website from
// the code. `pnpm docs:build` and `pnpm docs:dev` run this script before VitePress.
// The pages are not in git, because the code is their single source.
//
// The script reads the TypeScript sources of the packages, not their `dist` files.
// So the site builds without `pnpm build`. Vite loads the sources with the
// configuration of the tests, `vitest.config.ts`, which maps each `@zelkovajs/*`
// import to its `src` files.
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { createServer } from 'vite';

import type * as ConfigReference from '../../../packages/core/src/config-reference.ts';
import type * as Errors from '../../../packages/core/src/errors.ts';
import type * as Commands from '../../../packages/cli/src/commands.ts';
import type * as CliConfig from '../../../packages/cli/src/config.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const reference = fileURLToPath(new URL('../reference/', import.meta.url));

/** The heading of a generated page. Each page says where its content comes from. */
function header(title: string, sources: readonly string[]): string[] {
  const links = sources.map((s) => `[\`${s}\`](https://github.com/KontextMachine/zelkova/blob/staging/${s})`);
  return [
    '---',
    'editLink: false',
    '---',
    '',
    `<!-- The build generates this page with docs/site/scripts/generate-reference.ts. Do not edit it. -->`,
    '',
    `# ${title}`,
    '',
    `The build of the site generates this page from ${links.join(' and ')}.`,
    '',
  ];
}

/** A cell of a Markdown table. */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function table(head: readonly string[], rows: ReadonlyArray<readonly string[]>): string[] {
  return [
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ];
}

function code(text: string): string {
  return `\`${text}\``;
}

function configurationPage(settings: ConfigReference.SettingReference[], variables: readonly CliConfig.EnvironmentVariable[]): string {
  const lines = header('Configuration', ['packages/core/src/config-schema.ts', 'packages/cli/src/config.ts']);
  lines.push(
    'Zelkova merges three layers at startup. Each layer overrides the layer before it:',
    '',
    '1. the default of each setting;',
    '2. the configuration file: `zelkova.config.ts` in the project root, or the file that `ZELKOVA_CONFIG` names;',
    '3. the `ZELKOVA__` environment variables.',
    '',
    'Run `zelkova config` to print each value in effect and its source.',
    '',
    'A duration is a whole number and a unit: `ms`, `s`, `m`, `h` or `d`. An example is `30s`.',
    '',
    'An environment variable for a list holds a JSON array, or values with commas between them.',
    '',
  );
  const sections = [...new Set(settings.map((s) => s.path.split('.')[0]!))];
  for (const section of sections) {
    lines.push(`## \`${section}\``, '');
    if (section === 'app') {
      lines.push(
        'Each other key under `app` belongs to the application. The application reads it with `setting(\'app.<key>\')`.',
        'The variable `ZELKOVA__APP__<KEY>` sets it.',
        '',
      );
    }
    const rows = settings
      .filter((s) => s.path.split('.')[0] === section)
      .map((s) => [
        code(s.path),
        code(s.variable),
        s.type,
        s.required ? 'required' : s.default === undefined ? 'none' : code(typeof s.default === 'string' ? s.default : JSON.stringify(s.default)),
        s.description ?? '',
      ]);
    lines.push(...table(['Setting', 'Environment variable', 'Type', 'Default', 'Description'], rows), '');
  }
  lines.push(
    '## Environment variables',
    '',
    'The configuration file does not hold these variables. Only the environment sets them.',
    '`zelkova config` prints a placeholder for the value of a secret variable.',
    '',
    ...table(
      ['Variable', 'Secret', 'Description'],
      variables.map((v) => [code(v.variable), v.secret === undefined ? 'no' : 'yes', v.description]),
    ),
    '',
  );
  return lines.join('\n');
}

function cliPage(
  commands: readonly Commands.CommandInfo[],
  variables: Readonly<Record<string, string>>,
  exitCodes: Readonly<Record<Errors.ExitCode, string>>,
  synopsis: (option: Commands.CommandOption) => string,
): string {
  const lines = header('The zelkova command', ['packages/cli/src/commands.ts', 'packages/core/src/errors.ts']);
  lines.push(
    'Run `zelkova help` to print the list of the commands.',
    '[Configuration](./configuration.md) states each setting and each environment variable.',
    '',
    '## Exit codes',
    '',
    ...table(['Code', 'Meaning'], Object.entries(exitCodes).map(([c, meaning]) => [code(c), meaning])),
    '',
  );
  const codes = Object.keys(exitCodes).map(Number) as Errors.ExitCode[];
  for (const command of commands) {
    lines.push(`## \`zelkova ${command.name}\``, '', command.description, '', '```sh');
    lines.push(['zelkova', command.name, ...command.options.map(synopsis)].join(' '), '```', '');
    if (command.options.length > 0) {
      lines.push(
        '### Options',
        '',
        ...table(
          ['Option', 'Required', 'Description'],
          command.options.map((o) => [code(o.value === undefined ? o.name : `${o.name} ${o.value}`), o.required === true ? 'yes' : 'no', o.description]),
        ),
        '',
      );
    }
    lines.push(
      '### Environment variables',
      '',
      ...table(
        ['Variable', 'Description'],
        command.variables.map((v) => [
          code(v),
          variables[v] ?? '',
        ]),
      ),
      '',
      '### Exit codes',
      '',
      ...table(['Code', 'Meaning'], codes.map((c) => [code(String(c)), command.exitCodes?.[c] ?? exitCodes[c]])),
      '',
    );
  }
  return lines.join('\n');
}

const server = await createServer({
  root,
  configFile: `${root}vitest.config.ts`,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
try {
  const load = (path: string): Promise<Record<string, unknown>> => server.ssrLoadModule(`${root}${path}`);
  const configReference = (await load('packages/core/src/config-reference.ts')) as typeof ConfigReference;
  const errors = (await load('packages/core/src/errors.ts')) as typeof Errors;
  const commands = (await load('packages/cli/src/commands.ts')) as typeof Commands;
  const cliConfig = (await load('packages/cli/src/config.ts')) as typeof CliConfig;

  await writeFile(`${reference}configuration.md`, configurationPage(configReference.settingReference(), cliConfig.ENVIRONMENT_VARIABLES));
  await writeFile(
    `${reference}cli.md`,
    cliPage(
      commands.COMMANDS,
      {
        ...Object.fromEntries(cliConfig.ENVIRONMENT_VARIABLES.map((v) => [v.variable, v.description])),
        ...commands.COMMAND_VARIABLES,
      },
      errors.EXIT_CODES,
      commands.optionSynopsis,
    ),
  );
} finally {
  await server.close();
}
