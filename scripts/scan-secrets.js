import { spawnSync } from 'node:child_process';
const git = process.env.WORKFLOW_GIT || 'git';
const staged = process.argv.includes('--staged');
const args = staged ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'] : ['ls-files', '-z'];
const list = spawnSync(git, args, { encoding: 'utf8' });
if (list.status !== 0) { console.error('Unable to list Git files.'); process.exit(1); }
const names = list.stdout.split('\0').filter(Boolean);
const forbidden = /(^|\/)(\.workflow|secrets|credentials|node_modules|\.product-review)(\/|$)|(^|\/)\.env($|\.(?!example$))|(?:apikey|api[_-]key).*\.local|\.(?:pem|key|p12|pfx)$/i;
let failed = false;
for (const name of names) {
  if (forbidden.test(name)) { console.error('Forbidden local file staged/tracked:', name); failed = true; continue; }
  if (/\.docx$/.test(name)) continue;
  const content = spawnSync(git, ['show', (staged ? ':' : 'HEAD:') + name], { encoding: 'utf8', maxBuffer: 10_000_000 });
  if (content.status !== 0) continue;
  if (/\bsk-[A-Za-z0-9_-]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{25,}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(content.stdout)) {
    console.error('Potential credential detected in:', name); failed = true;
  }
}
if (failed) process.exit(1);
console.log(`Secret scan passed for ${names.length} ${staged ? 'staged' : 'tracked'} files. Values are never printed.`);
