'use strict';
// Ends processes the probes' agents left running: only those whose command line has MARK.
// Run: node .claude/skills/validar-clis/scripts/cleanup.js
const cp = require('child_process');
const { MARK } = require('./lib');

const list = process.platform === 'win32'
  ? cp.execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`], { encoding: 'utf8' })
  : cp.execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
const left = list.split(/\r?\n/).map((l) => l.trim()).filter((l) => new RegExp(`^\\d+ .*node(\\.exe)?"? +-e .*${MARK}`).test(l));
for (const l of left) {
  const pid = Number(l.split(' ')[0]);
  try { process.kill(pid); console.log(`encerrado ${l.slice(0, 160)}`); } catch (e) { console.log(`não encerrado ${pid}: ${e.message}`); }
}
console.log(`${left.length} processo(s) de teste encontrado(s)`);
