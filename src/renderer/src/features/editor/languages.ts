// File extension -> Monaco language id (ported from the legacy editor).
import { basename } from '@/lib/format';

const LANGS: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  json: 'json', jsonl: 'json', jsonc: 'json', md: 'markdown', markdown: 'markdown', mdx: 'mdx', html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', cs: 'csharp', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', c: 'c', h: 'cpp',
  php: 'php', sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', env: 'ini',
  xml: 'xml', svg: 'xml', xaml: 'xml', csproj: 'xml', sql: 'sql', kt: 'kotlin', kts: 'kotlin', swift: 'swift', lua: 'lua', dart: 'dart', vue: 'html', bat: 'bat', cmd: 'bat',
  dockerfile: 'dockerfile', r: 'r', scala: 'scala', graphql: 'graphql', gql: 'graphql', fs: 'fsharp', ex: 'elixir', exs: 'elixir', jl: 'julia', pl: 'perl', tf: 'hcl', hcl: 'hcl',
  sol: 'sol', proto: 'proto', clj: 'clojure', coffee: 'coffeescript', hbs: 'handlebars', liquid: 'liquid', twig: 'twig', pug: 'pug', vb: 'vb', m: 'objective-c',
};

const BY_NAME: Record<string, string> = {
  dockerfile: 'dockerfile', makefile: 'shell', '.gitignore': 'ini', '.gitattributes': 'ini', '.editorconfig': 'ini', '.npmrc': 'ini', '.env': 'ini',
};

export function languageFor(path: string): string {
  const name = basename(path).toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  if (name.startsWith('dockerfile')) return 'dockerfile';
  if (name.startsWith('.env.')) return 'ini';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  return LANGS[ext] || 'plaintext';
}

/** Readable name for the toolbar. */
export const LANGUAGE_LABEL: Record<string, string> = {
  javascript: 'JavaScript', typescript: 'TypeScript', json: 'JSON', markdown: 'Markdown', mdx: 'MDX', html: 'HTML', css: 'CSS', scss: 'SCSS', less: 'Less',
  python: 'Python', ruby: 'Ruby', go: 'Go', rust: 'Rust', java: 'Java', csharp: 'C#', cpp: 'C++', c: 'C', php: 'PHP', shell: 'Shell', powershell: 'PowerShell',
  yaml: 'YAML', ini: 'INI', xml: 'XML', sql: 'SQL', kotlin: 'Kotlin', swift: 'Swift', lua: 'Lua', dart: 'Dart', bat: 'Batch', dockerfile: 'Dockerfile',
  r: 'R', scala: 'Scala', graphql: 'GraphQL', plaintext: 'Texto', fsharp: 'F#', elixir: 'Elixir', julia: 'Julia', perl: 'Perl', hcl: 'HCL',
};
