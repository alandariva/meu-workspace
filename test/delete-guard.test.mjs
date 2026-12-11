// Bloqueio de exclusões fora do projeto (src/main/providers/api/delete-guard.mjs). Só a regra:
// nenhum comando roda aqui. Run with: npm run check
import assert from 'node:assert';
import { checkCommand } from '../src/main/providers/api/delete-guard.mjs';

let failures = 0;
const test = (name, fn) => {
  try { fn(); console.log('  ok  ' + name); } catch (e) { failures++; console.log('  FALHOU  ' + name + '\n' + e.message); }
};

const WIN = { platform: 'win32', cwd: 'E:\\projetos\\meu-workspace', home: 'C:\\Users\\aland', temps: ['C:\\Users\\aland\\AppData\\Local\\Temp'] };
const bash = (c) => checkCommand(c, { ...WIN, shell: 'bash' });
const pwsh = (c) => checkCommand(c, { ...WIN, shell: 'powershell' });
const blocked = (r, c) => assert.ok(r && /^Bloqueado/.test(r), 'deveria bloquear: ' + c);
const free = (r, c) => assert.strictEqual(r, null, 'deveria liberar: ' + c + '\n' + r);

console.log('Bloqueio de exclusões fora do projeto');
test('os dois comandos do incidente de 2026-12-10', () => {
  const first = "node -e \"const fs=require('fs'); fs.writeFileSync(t,buf);\" && echo ---DIFF--- && git diff --stat -- src/main/api-agents.js && rm -rf /e && git checkout HEAD -- README.md && echo readme-restored";
  const second = 'git checkout HEAD -- README.md src/main/api-agents.js && rm -rf /e && git status --short && echo ---CLEAN---';
  for (const c of [first, second]) {
    const r = bash(c);
    blocked(r, c);
    assert.match(r, /E:\\/);
    assert.match(r, /raiz do disco E:/);
  }
});
test('Git Bash: raízes de unidade, pasta do usuário e fora do projeto', () => {
  for (const c of ['rm -rf /e', 'rm -rf /e/', 'rm -rf /c/Users', 'rm -rf /e/projetos/LivingCharacter', 'rm -rf "/e"', 'rm -r -f /d/*',
    'rm -rf ~', 'rm -rf ~/projetos', 'rm -rf $HOME', 'rm -rf "${HOME}/x"', 'rm -rf ../outro', 'rm -rf ./../../x', 'rm -rf /',
    'rm -rf "E:\\"', 'rm -rf E:/projetos/outro', 'rm -rf E:', 'cd .. && rm -rf outro', 'cd /e; rm -rf projetos', 'cd && rm -rf x',
    'find /e/projetos -name "*.tmp" -delete', 'find /e -type d | xargs rm -rf', 'ls | xargs rm -rf /c/x', 'sudo rm -rf /e',
    'rm -rf E:\\projetos\\meu-workspace', 'git -C /e/projetos/outro clean -fdx', '/usr/bin/rm -rf /e',
    "bash -c 'cd /e && rm -rf projetos'", 'rmdir /e/x', 'unlink /c/x/y'] ) blocked(bash(c), c);
});
test('código inline que apaga fora do projeto', () => {
  for (const c of [
    "node -e \"require('fs').rmSync('E:/projetos', {recursive: true, force: true})\"",
    "node -e \"require('fs').rmSync(String.raw`E:\\projetos`, {recursive: true})\"",
    "python -c \"import shutil; shutil.rmtree(r'E:\\projetos')\"",
    "python -c \"import os; os.remove('/c/Users/aland/x.txt')\"",
  ]) blocked(bash(c), c);
});
test('variável que não dá para conferir', () => {
  for (const c of ['rm -rf "$DIR/"', 'rm -rf $ALVO', 'd=/e; rm -rf $d']) {
    const r = bash(c);
    blocked(r, c);
  }
  assert.match(bash('rm -rf "$DIR/"'), /\$DIR/);
});
test('PowerShell e cmd', () => {
  for (const c of ['Remove-Item -Recurse -Force E:\\', 'Remove-Item -Recurse -Force "E:\\projetos\\outro"', 'Remove-Item -Path:E:\\x -Recurse',
    'Get-ChildItem E:\\ | Remove-Item -Recurse -Force', '$p = "E:\\x"; Remove-Item -Recurse $p', 'rd /s /q E:\\projetos\\outro',
    'cmd /c rd /s /q C:\\Users\\aland', 'del /s /q C:\\Users\\aland\\*.txt', 'Remove-Item -Recurse $env:USERPROFILE\\Documents',
    'Set-Location E:\\; Remove-Item -Recurse projetos', '[System.IO.Directory]::Delete("E:\\projetos", $true)', 'ri -r -fo E:\\x',
    'Remove-Item -Recurse ~\\Desktop'] ) blocked(pwsh(c), c);
});
test('apagar dentro do projeto e na pasta temporária continua livre', () => {
  for (const c of ['rm -rf build', 'rm -rf ./dist node_modules', 'rm -f .count.py .stage1.py', 'rm -rf release/win-unpacked',
    'git clean -fdx', 'git clean -fd -- test/tmp', 'rm -rf /tmp/mw-x', 'rm -rf "$TMPDIR/x"', 'rm -rf build 2>/dev/null', 'rm -rf build > /dev/null 2>&1',
    'rm -rf E:/projetos/meu-workspace/dist', 'rm -rf /e/projetos/meu-workspace/dist', 'rm -rf "E:\\projetos\\meu-workspace\\out dir"',
    'cd src && rm -rf ../dist', 'git rm --cached src/x.js', 'find . -name "*.log" -delete', 'rm -rf src/../dist',
    "node -e \"require('fs').rmSync('dist', {recursive: true, force: true})\"", 'rm -rf ~/AppData/Local/Temp/x',
    'for f in a b; do echo $f; done; rm -rf build']) free(bash(c), c);
  for (const c of ['Remove-Item -Recurse -Force dist', 'Remove-Item -Recurse $env:TEMP\\mw-x', 'rd /s /q build', 'del /s /q dist\\*.js',
    'Get-ChildItem -Recurse -Filter *.log | Remove-Item -Force', 'Remove-Item build -Recurse -Force:$true -ErrorAction SilentlyContinue',
    'Get-ChildItem dist | ForEach-Object { Remove-Item $_.FullName -Recurse }', 'Remove-Item E:\\projetos\\meu-workspace\\dist -Recurse']) free(pwsh(c), c);
});
test('comandos que não apagam nada não são afetados', () => {
  for (const c of ['ls /e', 'ls -la /e/projetos/ 2>&1 | head -60', 'cat /c/Users/aland/.gitconfig', 'cp -r /e/projetos/outro/x .', 'cd /e && ls',
    'git status --short; git diff --stat', 'npm test', 'node -e "console.log(require(\'os\').homedir())"', 'echo $HOME', 'test -e /e/projetos/x && echo ok'])
    free(bash(c), c);
  for (const c of ['Get-ChildItem E:\\', 'Get-Content C:\\Users\\aland\\.gitconfig', 'Copy-Item E:\\x\\a.txt .']) free(pwsh(c), c);
});
test('Linux e macOS', () => {
  const nix = (c) => checkCommand(c, { platform: 'linux', shell: 'bash', cwd: '/home/ana/proj', home: '/home/ana', temps: ['/tmp'] });
  for (const c of ['rm -rf /', 'rm -rf ~', 'rm -rf /home/ana', 'rm -rf ../x', 'rm -rf "$HOME/docs"', 'rm -rf /etc/x', 'rm -rf /home/ana/proj']) blocked(nix(c), c);
  for (const c of ['rm -rf build', 'rm -rf /tmp/x', 'rm -rf /home/ana/proj/dist', 'rm -rf ~/proj/dist', 'rm -f x 2>/dev/null']) free(nix(c), c);
});

if (failures) { console.log(failures + ' falha(s)'); process.exit(1); }
console.log('todos os testes passaram');
