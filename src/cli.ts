// Command line of the harness. Run with: npm run harness -- <command>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { defaultEnvFileContent, envFilePath, loadConfig, REPO_ROOT } from './config.ts';
import { migrate } from './db/migrate.ts';
import { createPool } from './db/pool.ts';
import { formatReport, runDoctor } from './doctor.ts';
import { expireLeases } from './leases.ts';

const USAGE = `Usage: npm run harness -- <command>

  init            Create the env file outside the repository (an existing file is kept).
  doctor [--json] Check this machine. Exit 0 = ready, 1 = something to install or run,
                  2 = a human action is pending, 3 = Node is not usable.
  db up           Start PostgreSQL with Docker Compose and apply the migrations.
  db migrate      Apply pending migrations.
  db down         Stop PostgreSQL. The data volume is kept.
  sweep           Expire leases past their deadline and list them.`;

function init(): number {
  const file = envFilePath();
  if (fs.existsSync(file)) {
    console.log(`Env file already exists, left unchanged: ${file}`);
    return 0;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, defaultEnvFileContent(), { encoding: 'utf8', mode: 0o600 });
  console.log(`Created ${file} with a random database password and the default data directory.`);
  return 0;
}

function compose(args: string[]): number {
  const config = loadConfig();
  const result = spawnSync(
    'docker',
    ['compose', '--env-file', config.envFile, '-f', path.join(REPO_ROOT, 'compose.yaml'), ...args],
    { stdio: 'inherit', windowsHide: true },
  );
  if (result.error) throw result.error;
  return result.status ?? 1;
}

async function migrateDatabase(): Promise<number> {
  const pool = createPool(loadConfig().databaseUrl, 1);
  try {
    const applied = await migrate(pool);
    console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'No pending migrations.');
    return 0;
  } finally {
    await pool.end();
  }
}

async function sweep(): Promise<number> {
  const pool = createPool(loadConfig().databaseUrl, 1);
  try {
    const { expired, overdue } = await expireLeases(pool, new Date());
    for (const lease of expired) console.log(`expired  lease ${lease.leaseId} on ${lease.kind}:${lease.targetId} (holder ${lease.holder.id})`);
    for (const lease of overdue) console.log(`overdue  lease ${lease.leaseId} on ${lease.kind}:${lease.targetId} (holder ${lease.holder.id})`);
    if (expired.length + overdue.length === 0) console.log('Nothing to expire.');
    return 0;
  } finally {
    await pool.end();
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, sub] = argv;
  switch (command) {
    case 'init':
      return init();
    case 'doctor': {
      const report = await runDoctor();
      console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report.results));
      return report.exitCode;
    }
    case 'db':
      if (sub === 'up') {
        const status = compose(['up', '-d', '--wait']);
        return status === 0 ? migrateDatabase() : status;
      }
      if (sub === 'migrate') return migrateDatabase();
      if (sub === 'down') return compose(['stop']);
      break;
    case 'sweep':
      return sweep();
  }
  console.log(USAGE);
  return command === undefined || command === 'help' ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
