import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const [command,...args]=process.argv.slice(2);
const docker=existsSync('data/.postgres') && !process.env.SAT_DB_DRIVER && !process.env.SAT_HOME && !process.env.SAT_DB_PATH;
const entry=command==='audit' ? ['scripts/audit-workspaces.mjs', ...args] : ['dist/server/cli.mjs',command,...args];
const env=['SAT_WORKSPACE','SAT_RESTORE_DATABASE'].filter(key=>process.env[key]).flatMap(key=>['-e',key]);
if (!docker && command!=='audit' && !existsSync('dist/server/cli.mjs')) {
  const build=spawnSync(process.execPath,['scripts/build-server.mjs'],{stdio:'inherit'});
  if(build.status!==0) process.exit(1);
}
const run=docker ? spawnSync('docker',['exec',...env,'simple-ai-tracker','node',...entry],{stdio:'inherit'})
                 : spawnSync(process.execPath,entry,{stdio:'inherit'});
process.exitCode=run.status??1;
