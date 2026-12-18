import path from 'node:path';
import { isFile } from '../util.js';

// One resolver for config, doctor and the actual host process. The Windows
// launchers for WSL aren't standalone Bash installations.
export function windowsBashPath(env = process.env) {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')];
  const candidates = roots.filter(Boolean).map(dir => path.join(dir, 'Git', 'bin', 'bash.exe'));
  const search = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const dir of search.split(path.delimiter)) {
    const folder = dir.replace(/^"|"$/g, '');
    if (folder && path.isAbsolute(folder)) candidates.push(path.join(folder, 'bash.exe'));
  }
  return candidates.find(file => !/[\\/](?:System32|Sysnative|WindowsApps)[\\/]/i.test(file) && isFile(file));
}
