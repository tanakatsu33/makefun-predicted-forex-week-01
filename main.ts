import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

try {
  const source = join(process.env.MAKEFUN_BOT_DIR || '/bot', 'PREDICTED.json');
  const output = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const info = await stat(source);
  if (!info.isFile() || info.size > 16384) throw new Error('Receipt must be a file of at most 16384 bytes');
  const bytes = await readFile(source);
  if (bytes.length > 16384) throw new Error('Receipt exceeds 16384 bytes');
  JSON.parse(bytes.toString('utf8'));
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'PREDICTED.json'), bytes);
} catch (error) {
  console.error(`Cannot copy PREDICTED.json: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
